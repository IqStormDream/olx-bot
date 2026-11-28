// Perfecto Assistant — Telegram bot with menus, running on a free Cloudflare Worker.
// Settings (Cloudflare → your worker → Settings → Variables and Secrets):
//   BOT_TOKEN   (secret)  token from @BotFather
//   IG_USER_ID  (secret)  your Instagram business account ID   (for the wantsandneeds button)
//   IG_TOKEN    (secret)  Meta access token                    (for the wantsandneeds button)
//   WN_USERNAME (text)    optional, defaults to "wantsandneeds"

const CONTENT_URL = "https://raw.githubusercontent.com/IqStormDream/olx-bot/main/content.json";

const MENUS = {
  main: {
    text: "👋 What do you need?",
    buttons: [[{ text: "🏗 Regant", callback_data: "regant" }, { text: "😂 Perfectorising", callback_data: "perfecto" }]],
  },
  regant: {
    text: "🏗 <b>Regant</b> — ad ideas",
    buttons: [
      [{ text: "🇺🇿 Trending ad reels", callback_data: "uz" }],
      [{ text: "🌍 Worldwide trending reels", callback_data: "world" }],
      [{ text: "⭐ wantsandneeds", callback_data: "wn" }],
      [{ text: "🎵 Song of the week", callback_data: "song" }],
      [{ text: "⬅️ Back", callback_data: "main" }],
    ],
  },
  perfecto: {
    text: "😂 <b>Perfectorising</b> — what to film",
    buttons: [
      [{ text: "🟢 Easy to make", callback_data: "easy" }],
      [{ text: "🚀 Harder, huge potential", callback_data: "hard" }],
      [{ text: "⬅️ Back", callback_data: "main" }],
    ],
  },
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const secret = await webhookSecret(env.BOT_TOKEN);

    if (url.pathname === "/setup") {
      const res = await tg(env, "setWebhook", {
        url: `${url.origin}/hook`,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
      });
      return new Response(res.ok ? "✅ Bot connected! Open Telegram and send /start" : `❌ ${res.description}`);
    }

    if (url.pathname === "/hook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handle(update, env).catch((e) => console.log("error", e)));
      return new Response("ok");
    }

    return new Response("Perfecto Assistant is running.");
  },
};

async function handle(update, env) {
  if (update.message) {
    const chatId = update.message.chat.id;
    return showMenu(env, chatId, "main");
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });

  if (data === "open") return showMenu(env, chatId, "main");

  if (MENUS[data]) {
    return tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: cq.message.message_id,
      text: MENUS[data].text,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: MENUS[data].buttons },
    });
  }

  const backTo = ["easy", "hard"].includes(data) ? "perfecto" : "regant";
  let text;
  if (data === "wn") {
    text = await latestReel(env);
  } else {
    const content = await loadContent();
    text = content ? render(content, data) : "⚠️ Couldn't load today's content. Try again in a minute.";
  }
  await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: false });
  return showMenu(env, chatId, backTo);
}

function showMenu(env, chatId, name) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: MENUS[name].text,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: MENUS[name].buttons },
  });
}

async function loadContent() {
  try {
    const res = await fetch(CONTENT_URL, { cf: { cacheTtl: 120 } });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function render(c, key) {
  const head = `<i>Updated: ${esc(c.updated || "")}</i>\n\n`;
  if (key === "song") {
    const s = c.regant.song;
    return `${head}🎵 <b>Song of the week</b>\n<b>${esc(s.title)}</b>\n${s.link}\n\n💡 ${esc(s.note)}`;
  }
  const titles = { uz: "🇺🇿 Trending ad reels", world: "🌍 Worldwide trending reels", easy: "🟢 Easy to make", hard: "🚀 Harder, huge potential" };
  const section = key === "uz" || key === "world" ? c.regant[key] : c.perfecto[key];
  if (!section) return "Nothing here yet.";
  let out = `${head}<b>${titles[key]}</b>\n${esc(section.intro || "")}\n`;
  section.items.forEach((it, i) => {
    out += `\n<b>${i + 1}. ${esc(it.title)}</b>\n${it.link ? it.link + "\n" : ""}➡️ ${esc(it.note)}\n`;
  });
  if (["easy", "hard"].includes(key) && c.best_today) out += `\n🏆 ${esc(c.best_today)}`;
  return out;
}

async function latestReel(env) {
  const user = env.WN_USERNAME || "wantsandneeds";
  const profile = `https://www.instagram.com/${user}/`;
  if (!env.IG_USER_ID || !env.IG_TOKEN) {
    return `⭐ <b>${user}</b>\nThe automatic latest-reel button isn't connected yet (Instagram API setup pending).\nTheir page: ${profile}`;
  }
  const fields = `business_discovery.username(${user}){media.limit(15){permalink,media_product_type,caption,timestamp}}`;
  const api = `https://graph.facebook.com/v21.0/${env.IG_USER_ID}?fields=${encodeURIComponent(fields)}&access_token=${env.IG_TOKEN}`;
  try {
    const res = await fetch(api);
    const json = await res.json();
    if (json.error) return `⚠️ Instagram API error: ${esc(json.error.message)}\nTheir page: ${profile}`;
    const media = json.business_discovery?.media?.data || [];
    const reel = media.find((m) => m.media_product_type === "REELS") || media[0];
    if (!reel) return `No posts found.\nTheir page: ${profile}`;
    const date = (reel.timestamp || "").slice(0, 10);
    const caption = (reel.caption || "").split("\n")[0].slice(0, 150);
    return `⭐ <b>${user}</b> — latest reel (${date})\n${reel.permalink}\n\n${esc(caption)}`;
  } catch (e) {
    return `⚠️ Couldn't reach Instagram right now.\nTheir page: ${profile}`;
  }
}

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function webhookSecret(token) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`hook:${token}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
