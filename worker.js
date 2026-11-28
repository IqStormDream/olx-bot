// Perfecto Assistant: Telegram bot with menus, running on a free Cloudflare Worker.
// Menus and content come from content.json in the GitHub repo, so new buttons
// and daily updates need no changes here.
// Settings (Cloudflare > worker > Settings > Variables and Secrets):
//   BOT_TOKEN   (secret)  token from @BotFather
//   IG_USER_ID  (secret)  your Instagram business account ID   (Wants and Needs button)
//   IG_TOKEN    (secret)  Meta access token                    (Wants and Needs button)
//   WN_USERNAME (text)    optional, defaults to "wantsandneedsbrand_"

const CONTENT_URL = "https://raw.githubusercontent.com/IqStormDream/olx-bot/main/content.json";

// Used only if content.json can't be loaded.
const FALLBACK_MENUS = {
  main: { text: "What do you need?", buttons: [[["Regant", "regant"], ["Perfectorising", "perfecto"]]] },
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
      return new Response(res.ok ? "Bot connected. Open Telegram and send /start" : `Error: ${res.description}`);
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
  const content = await loadContent();
  const menus = content?.menus || FALLBACK_MENUS;

  if (update.message) {
    return showMenu(env, update.message.chat.id, menus, "main");
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });

  if (data === "open") return showMenu(env, chatId, menus, "main");

  if (menus[data]) {
    return tg(env, "editMessageText", {
      chat_id: chatId,
      message_id: cq.message.message_id,
      text: menus[data].text,
      parse_mode: "HTML",
      reply_markup: keyboard(menus[data].buttons),
    });
  }

  let text;
  let back = "regant";
  if (data === "wn") {
    text = await latestReel(env);
  } else if (content?.sections?.[data]) {
    const s = content.sections[data];
    back = s.back || "main";
    text = render(content, s, back === "perfecto");
  } else {
    text = "Couldn't load this right now. Try again in a minute.";
    back = "main";
  }
  await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: false });
  return showMenu(env, chatId, menus, menus[back] ? back : "main");
}

function keyboard(rows) {
  return { inline_keyboard: rows.map((row) => row.map(([text, data]) => ({ text, callback_data: data }))) };
}

function showMenu(env, chatId, menus, name) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: menus[name].text,
    parse_mode: "HTML",
    reply_markup: keyboard(menus[name].buttons),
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

function render(c, s, showBest) {
  let out = `<b>${esc(s.title)}</b>\n<i>Updated ${esc(c.updated || "")}</i>\n`;
  if (s.intro) out += `\n${esc(s.intro)}\n`;
  (s.items || []).forEach((it, i) => {
    out += `\n<b>${i + 1}. ${esc(it.title)}</b>\n`;
    if (it.link) out += `${it.link}\n`;
    out += `${esc(it.note)}\n`;
  });
  if (showBest && c.best_today) out += `\n<b>Best to film today:</b> ${esc(c.best_today)}`;
  return out;
}

async function latestReel(env) {
  const user = env.WN_USERNAME || "wantsandneedsbrand_";
  const profile = `https://www.instagram.com/${user}/`;
  if (!env.IG_USER_ID || !env.IG_TOKEN) {
    return `<b>Wants and Needs</b>\nThe automatic latest-reel button isn't connected yet (Instagram API setup pending).\nTheir reels: ${profile}reels/`;
  }
  const fields = `business_discovery.username(${user}){media.limit(15){permalink,media_product_type,caption,timestamp}}`;
  const api = `https://graph.facebook.com/v21.0/${env.IG_USER_ID}?fields=${encodeURIComponent(fields)}&access_token=${env.IG_TOKEN}`;
  try {
    const json = await (await fetch(api)).json();
    if (json.error) return `Instagram API error: ${esc(json.error.message)}\nTheir page: ${profile}`;
    const media = json.business_discovery?.media?.data || [];
    const reel = media.find((m) => m.media_product_type === "REELS") || media[0];
    if (!reel) return `No posts found.\nTheir page: ${profile}`;
    const date = (reel.timestamp || "").slice(0, 10);
    const caption = (reel.caption || "").split("\n")[0].slice(0, 150);
    return `<b>Wants and Needs</b> | latest reel (${date})\n${reel.permalink}\n\n${esc(caption)}`;
  } catch {
    return `Couldn't reach Instagram right now.\nTheir page: ${profile}`;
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
