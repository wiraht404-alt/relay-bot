import { DurableObject } from "cloudflare:workers";

const TYPES = { "**": "Bold", "__": "Italic", "--": "Underline", "~~": "Strike", "||": "Spoiler", "`": "Mono" };
const TOKEN_RE = /```([\s\S]+?)```|`([^`\n]+)`|(\*\*|__|--|~~|\|\|)([\s\S]+?)\3|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/;

// تبدیل Markdown به متن + متادیتا (طول‌ها در جاوااسکریپت همان UTF-16 هستند)
function parse(raw) {
  let text = "";
  const parts = [];
  const add = (type, from, extra) => parts.push({ type, from_index: from, length: text.length - from, ...extra });
  function inline(s) {
    let m;
    while ((m = TOKEN_RE.exec(s))) {
      text += s.slice(0, m.index);
      const from = text.length;
      if (m[1]) { text += m[1]; add("Pre", from); }
      else if (m[2]) { text += m[2]; add("Mono", from); }
      else if (m[3]) { inline(m[4]); add(TYPES[m[3]], from); }
      else { inline(m[5]); add("Link", from, { link_url: m[6] }); }
      s = s.slice(m.index + m[0].length);
    }
    text += s;
  }
  // بلوک‌های کد دست‌نخورده می‌مانند؛ بقیه برای نقل‌قول خط‌به‌خط بررسی می‌شوند
  raw.split(/(```[\s\S]+?```)/).forEach((block, i) => {
    if (i % 2) return inline(block);
    block.split("\n").forEach((line, j) => {
      if (j) text += "\n";
      const q = line.match(/^>\s?(.*)/), from = text.length;
      inline(q ? q[1] : line);
      if (q && text.length > from) add("Quote", from);
    });
  });
  return { text, parts };
}

// تقسیم متن بلند؛ هر تکه متادیتای خودش را دارد
function split(text, parts) {
  const out = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4000, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    const p = parts.filter(x => x.from_index < end && x.from_index + x.length > start).slice(0, 30)
      .map(x => {
        const a = Math.max(x.from_index, start), b = Math.min(x.from_index + x.length, end);
        return { ...x, from_index: a - start, length: b - a };
      });
    out.push({ text: text.slice(start, end), parts: p });
    start = end;
  }
  return out;
}

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.q("CREATE TABLE IF NOT EXISTS posts(id INTEGER PRIMARY KEY, data TEXT, at INTEGER)");
    this.q("CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY)");
  }
  q(sql, ...p) { return this.ctx.storage.sql.exec(sql, ...p).toArray(); }

  async api(method, body) {
    try {
      const r = await fetch(`https://botapi.rubika.ir/v3/${this.env.TOKEN}/${method}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      const out = await r.json();
      console.log(method, JSON.stringify(out));
      return out.status === "OK" ? null : JSON.stringify(out);
    } catch (e) {
      console.log(method, e.message);
      return e.message;
    }
  }
  say(text, buttons) {
    const body = { chat_id: this.env.OWNER_ID, text };
    if (buttons) body.inline_keypad = {
      rows: buttons.map(row => ({ buttons: row.map(([id, label]) => ({ id, type: "Simple", button_text: label })) }))
    };
    return this.api("sendMessage", body);
  }

  // کپی پیام به کانال (بدون فوروارد)
  async publish(post) {
    const channel = this.env.CHANNEL_ID;
    if (!channel) return "CHANNEL_ID تنظیم نشده";
    const meta = p => p.length ? { metadata: { meta_data_parts: p } } : {};
    if (post.file_id)
      return this.api("sendFile", { chat_id: channel, file_id: post.file_id, text: post.text, ...meta(post.parts.slice(0, 30)) });
    for (const c of split(post.text, post.parts)) {
      const error = await this.api("sendMessage", { chat_id: channel, text: c.text, ...meta(c.parts) });
      if (error) return error;
    }
    return null;
  }

  async handle(chat, m) {
    if ((m.text || "").trim() === "/id") return this.api("sendMessage", { chat_id: chat, text: "شناسه: " + chat });
    if (chat !== this.env.OWNER_ID) return;
    const button = m.aux_data?.button_id;
    const key = chat + m.message_id + (button || "");
    if (this.q("SELECT id FROM seen WHERE id=?", key).length) return;
    this.q("INSERT INTO seen VALUES(?)", key);

    if (button) {
      const [action, id, minutes] = button.split(":");
      const row = this.q("SELECT * FROM posts WHERE id=?", Number(id))[0];
      if (!row) return this.say("این پیام قبلاً ارسال یا لغو شده");
      if (action === "later") {
        this.q("UPDATE posts SET at=? WHERE id=?", Date.now() + minutes * 6e4, row.id);
        return this.say(`⏰ ${minutes} دقیقه‌ی دیگه ارسال می‌شه`, [[[`cancel:${row.id}`, "❌ لغو"]]]);
      }
      this.q("DELETE FROM posts WHERE id=?", row.id);
      if (action === "cancel") return this.say("لغو شد");
      return this.report(await this.publish(JSON.parse(row.data)));
    }

    const text = m.text || "";
    if (text === "/start") return this.say("پیامت رو بفرست تا کپی بشه توی کانال.\nزمان دلخواه: /schedule 90 و بعد پیام رو بفرست.\n/status وضعیت");
    if (text === "/status") return this.say(`کانال: ${this.env.CHANNEL_ID || "تنظیم نشده"}\nدر صف: ${this.q("SELECT id FROM posts WHERE at IS NOT NULL").length}`);
    if (text.startsWith("/schedule")) {
      const n = parseInt(text.split(/\s+/)[1], 10);
      if (!(n > 0)) return this.say("مثال: /schedule 60");
      await this.ctx.storage.put("delay", n);
      return this.say(`پیام بعدی ${n} دقیقه‌ی دیگه ارسال می‌شه`);
    }

    const file_id = (m.file || m.sticker?.file)?.file_id;
    if (!text && !file_id) return this.say("این نوع پیام پشتیبانی نمی‌شه");
    const parsed = m.metadata?.meta_data_parts ? { text, parts: m.metadata.meta_data_parts } : parse(text);
    const delay = await this.ctx.storage.get("delay");
    await this.ctx.storage.delete("delay");
    const { id } = this.q("INSERT INTO posts(data,at) VALUES(?,?) RETURNING id",
      JSON.stringify({ ...parsed, file_id }), delay ? Date.now() + delay * 6e4 : null)[0];
    if (delay) return this.say("⏰ توی صف قرار گرفت", [[[`cancel:${id}`, "❌ لغو"]]]);
    return this.say("کی ارسال بشه؟", [
      [[`now:${id}`, "✅ الان"]],
      [[`later:${id}:10`, "۱۰ دقیقه"], [`later:${id}:60`, "۱ ساعت"], [`later:${id}:1440`, "فردا"]],
      [[`cancel:${id}`, "❌ لغو"]]
    ]);
  }

  report(error) {
    return this.say(error ? "❌ ارسال نشد:\n" + error : "✅ پیام به کانال ارسال شد");
  }

  async tick() {
    for (const row of this.q("SELECT * FROM posts WHERE at<=?", Date.now())) {
      this.q("DELETE FROM posts WHERE id=?", row.id);
      await this.report(await this.publish(JSON.parse(row.data)));
    }
  }
}

const stub = env => env.BOT.get(env.BOT.idFromName("main"));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!env.TOKEN || !env.SECRET) return new Response("TOKEN و SECRET رو تنظیم کن");
    if (url.pathname === `/setup/${env.SECRET}`) {
      const results = [];
      for (const type of ["ReceiveUpdate", "ReceiveInlineMessage"]) {
        const r = await fetch(`https://botapi.rubika.ir/v3/${env.TOKEN}/updateBotEndpoints`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: `${url.origin}/hook/${env.SECRET}`, type })
        });
        results.push(await r.text());
      }
      return new Response(results.join("\n"));
    }
    if (req.method === "POST" && url.pathname.startsWith(`/hook/${env.SECRET}`)) {
      const body = await req.json().catch(() => ({}));
      const u = body.update, i = body.inline_message;
      if (u?.type === "NewMessage") await stub(env).handle(u.chat_id, u.new_message);
      else if (i) await stub(env).handle(i.chat_id, i);
      return Response.json({ status: "OK" });
    }
    return new Response("Bot is running");
  },
  async scheduled(event, env) { await stub(env).tick(); }
};
