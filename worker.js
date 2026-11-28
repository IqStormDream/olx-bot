// Perfecto Assistant: Telegram bot with menus, running on a free Cloudflare Worker.
// Menus and content come from content.json in the GitHub repo, so new buttons
// and daily updates need no changes here.
// Settings (Cloudflare > worker > Settings > Variables and Secrets):
//   BOT_TOKEN   (secret)  token from @BotFather
//   IG_USER_ID  (secret)  your Instagram business account ID   (Wants and Needs button)
//   IG_TOKEN    (secret)  Meta access token                    (Wants and Needs button)
//   WN_USERNAME (text)    optional, defaults to "wantsandneedsbrand_"

const CONTENT_URL = "https://raw.githubusercontent.com/IqStormDream/olx-bot/main/content.json";

// Gym log needs a KV namespace bound as GYM (Settings > Bindings) and a cron
// trigger "0 16 * * *" (21:00 Tashkent) for the evening check.

// Used only if content.json can't be loaded.
const FALLBACK_MENUS = {
  main: { text: "What do you need?", buttons: [[["Regant", "regant"], ["Perfectorising", "perfecto"]], [["Gym", "gym"]]] },
};

const GYM_MENU = {
  text: "<b>Gym</b>",
  buttons: [
    [["Trained today", "g_today"]],
    [["Log a lift", "g_lift"]],
    [["My PRs", "g_prs"], ["This month", "g_month"]],
    [["Back", "main"]],
  ],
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

  // Evening check at 21:00 Tashkent: ask if today isn't logged yet.
  async scheduled(event, env, ctx) {
    if (!env.GYM) return;
    const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
    for (const chatId of chats) {
      const days = await getJSON(env, `${chatId}:days`, {});
      if (days[today()]) continue;
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "Did you train today?",
        reply_markup: keyboard([[["Yes, I trained", "g_today"], ["Rest day", "g_rest"]]]),
      });
    }
  },
};

async function handle(update, env) {
  const content = await loadContent();
  const menus = { ...(content?.menus || FALLBACK_MENUS), gym: GYM_MENU };

  if (update.message) {
    const chatId = update.message.chat.id;
    await rememberChat(env, chatId);
    const lift = parseLift(update.message.text || "");
    if (lift && env.GYM) {
      await tg(env, "sendMessage", { chat_id: chatId, text: await logLift(env, chatId, lift), parse_mode: "HTML" });
      return showMenu(env, chatId, menus, "gym");
    }
    return showMenu(env, chatId, menus, "main");
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });

  if (data === "open") return showMenu(env, chatId, menus, "main");

  if (data.startsWith("g_")) {
    await rememberChat(env, chatId);
    const text = env.GYM ? await gymAction(env, chatId, data) : "Gym log isn't set up yet: the GYM storage binding is missing in Cloudflare.";
    await tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML" });
    return data === "g_lift" ? null : showMenu(env, chatId, menus, "gym");
  }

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

// ---------- gym log ----------

function today() {
  return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10); // Tashkent date
}

async function getJSON(env, key, fallback) {
  const v = await env.GYM.get(key);
  return v ? JSON.parse(v) : fallback;
}

async function rememberChat(env, chatId) {
  if (!env.GYM) return;
  const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
  if (!chats.includes(chatId)) {
    chats.push(chatId);
    await env.GYM.put("chats", JSON.stringify(chats));
  }
}

// "bench 80 5", "squat 100x5", "Bench Press 62.5 kg 8"
function parseLift(text) {
  const m = text.trim().match(/^([a-zA-ZЀ-ӿ' ]+?)\s+(\d+(?:[.,]\d+)?)\s*(?:kg)?\s*(?:x|\*|\s)\s*(\d+)$/i);
  if (!m) return null;
  return { name: m[1].trim().toLowerCase().replace(/\s+/g, " "), kg: parseFloat(m[2].replace(",", ".")), reps: parseInt(m[3], 10) };
}

async function markDay(env, chatId, kind) {
  const days = await getJSON(env, `${chatId}:days`, {});
  if (days[today()] !== "gym") days[today()] = kind;
  await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
  return days;
}

function stats(days) {
  const t = today();
  const month = t.slice(0, 7);
  const gymDays = Object.keys(days).filter((d) => days[d] === "gym").sort();
  const thisMonth = gymDays.filter((d) => d.startsWith(month));
  const weekAgo = new Date(Date.parse(t) - 6 * 86400000).toISOString().slice(0, 10);
  const thisWeek = gymDays.filter((d) => d >= weekAgo);
  // weekly streak: consecutive 7-day blocks (ending today) with at least one session
  let streak = 0;
  for (let w = 0; w < 52; w++) {
    const end = new Date(Date.parse(t) - w * 7 * 86400000).toISOString().slice(0, 10);
    const start = new Date(Date.parse(t) - (w * 7 + 6) * 86400000).toISOString().slice(0, 10);
    if (gymDays.some((d) => d >= start && d <= end)) streak++;
    else break;
  }
  return { thisMonth, thisWeek, streak };
}

async function gymAction(env, chatId, action) {
  if (action === "g_today") {
    const s = stats(await markDay(env, chatId, "gym"));
    return `Logged ${today()} as a gym day.\nThis week: ${s.thisWeek.length} session${s.thisWeek.length === 1 ? "" : "s"}. This month: ${s.thisMonth.length}.\nWeekly streak: ${s.streak} week${s.streak === 1 ? "" : "s"} in a row.`;
  }
  if (action === "g_rest") {
    await markDay(env, chatId, "rest");
    return "Rest day logged. Recover well.";
  }
  if (action === "g_lift") {
    return "Send your top set like this:\n<code>bench 80 5</code>\n(exercise, kg, reps). Also works: <code>squat 100x5</code>\nI'll tell you if it's a new personal record.";
  }
  if (action === "g_prs") {
    const prs = await getJSON(env, `${chatId}:prs`, {});
    const names = Object.keys(prs).sort();
    if (!names.length) return "No lifts logged yet. Tap 'Log a lift' to start.";
    return "<b>Personal records</b>\n" + names.map((n) => `${esc(n)}: ${prs[n].kg} kg x ${prs[n].reps} (${prs[n].date})`).join("\n");
  }
  if (action === "g_month") {
    const s = stats(await getJSON(env, `${chatId}:days`, {}));
    const dates = s.thisMonth.map((d) => d.slice(8)).join(", ") || "none yet";
    return `<b>This month</b>\nSessions: ${s.thisMonth.length}\nDays: ${dates}\nThis week: ${s.thisWeek.length}\nWeekly streak: ${s.streak}`;
  }
  return "Unknown action.";
}

async function logLift(env, chatId, lift) {
  await markDay(env, chatId, "gym");
  const prs = await getJSON(env, `${chatId}:prs`, {});
  const old = prs[lift.name];
  const isPR = !old || lift.kg > old.kg || (lift.kg === old.kg && lift.reps > old.reps);
  let text = `Saved: ${esc(lift.name)} ${lift.kg} kg x ${lift.reps}.`;
  if (isPR) {
    prs[lift.name] = { kg: lift.kg, reps: lift.reps, date: today() };
    await env.GYM.put(`${chatId}:prs`, JSON.stringify(prs));
    text += old ? `\n<b>New PR!</b> Previous best: ${old.kg} kg x ${old.reps} (${old.date}).` : "\nFirst entry for this lift, so it's your PR for now.";
  } else {
    text += `\nYour PR is ${old.kg} kg x ${old.reps} (${old.date}).`;
  }
  return text;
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
