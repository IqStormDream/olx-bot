// Perfecto Gym: Telegram gym log bot on a free Cloudflare Worker.
//
// Setup in Cloudflare (this worker > Settings):
//   Variables and Secrets:
//     BOT_TOKEN     (secret) token of the gym bot from @BotFather
//     CF_ACCOUNT_ID (text)   your Cloudflare account ID   (for the designed calendar picture)
//     CF_API_TOKEN  (secret) API token with "Browser Run - Edit" permission (same)
//   Bindings: KV namespace, variable name GYM
//   Trigger events: one Cron "*/30 * * * *"  (every 30 min: missed-exit check,
//                   08:00 morning message, 21:00 evening check, all Tashkent time)
// Then open https://<this-worker>.workers.dev/setup once.
//
// Everything you can change lives in Settings inside the bot. Without CF_ACCOUNT_ID /
// CF_API_TOKEN the bot falls back to a simple calendar picture.

// Your history from before this bot, added once the first time you use it.
const HISTORY = {
  sessions: 79,
  prs: { bench: { kg: 85, reps: 1, date: "before the bot" } },
};

const DEFAULTS = {
  goal: 12,
  title: "GYM LOG",
  tagline: "DISCIPLINE  •  CONSISTENCY  •  RESULTS",
  motto: "NO EXCUSES.\nJUST PROGRESS.",
  accent: "#7c5cff",
  muscles: ["Chest", "Back", "Legs", "Shoulders", "Biceps", "Triceps", "Traps", "Abs"],
  goals: [
    { text: "Hit 12 workouts", done: false },
    { text: "Build more muscle", done: false },
    { text: "Get visible abs", done: false },
    { text: "Increase bench to 100 kg", done: false },
  ],
  art: "default",
  notes: {},
  places: [],
  gymDays: [0, 1, 2, 3, 4, 5, 6], // 0 = Sunday ... 6 = Saturday
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function isGymDay(s) {
  const wd = new Date(Date.now() + 5 * 3600 * 1000).getUTCDay();
  return (s.gymDays || DEFAULTS.gymDays).includes(wd);
}

// The character from your design. Replace it any time with Settings > Side picture.
const DEFAULT_ART = "https://raw.githubusercontent.com/IqStormDream/olx-bot/main/gym_art.jpg";

const COLORS = [["Purple", "#7c5cff"], ["Blue", "#3b82f6"], ["Red", "#ef4444"], ["Green", "#22c55e"], ["Gold", "#eab308"], ["Silver", "#cbd5e1"]];

const ALIASES = { "bench press": "bench", "bp": "bench", "squats": "squat", "back squat": "squat", "deadlifts": "deadlift", "dl": "deadlift" };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

const GYM_MENU = [
  [["Trained today", "g_today"], ["What to train", "g_what"]],
  [["Log a lift", "g_lift"], ["Add a missed day", "g_missed"]],
  [["This month", "g_month"], ["My PRs", "g_prs"]],
  [["Progress", "g_prog"], ["Friends", "g_friends"]],
  [["Fix a mistake", "g_fix"], ["Settings", "g_settings"]],
];

const SETTINGS_MENU = [
  [["Gym days", "s_days"], ["Monthly goal", "s_goal"]],
  [["Goals list", "s_goals"]],
  [["Muscle groups", "s_muscles"], ["Notes", "s_note"]],
  [["Title and motto", "s_text"], ["Color", "s_color"]],
  [["Places", "s_places"], ["Side picture", "s_art"]],
  [["Auto check-in (iPhone)", "s_auto"], ["Notifications", "s_notif"]],
  [["Back", "g_menu"]],
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const secret = await webhookSecret(env.BOT_TOKEN);

    if (env.GYM && !(await env.GYM.get("public_url"))) await env.GYM.put("public_url", url.origin);

    if (url.pathname === "/setup") {
      const res = await tg(env, "setWebhook", {
        url: `${url.origin}/hook`,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
      });
      return new Response(res.ok ? "Gym bot connected. Open Telegram and send /start" : `Error: ${res.description}`);
    }

    // Called by the iPhone Shortcuts automations: /checkin?k=KEY&e=arrive|leave&p=Place
    if (url.pathname === "/checkin") {
      const chatId = parseInt((await env.GYM.get(`ckey:${url.searchParams.get("k") || ""}`)) || "0", 10);
      if (!chatId) return new Response("unknown key", { status: 403 });
      ctx.waitUntil(checkin(env, chatId, url.searchParams.get("e"), (url.searchParams.get("p") || "Gym").slice(0, 30)).catch((e) => console.log("checkin error", e && e.stack)));
      return new Response("ok");
    }

    if (url.pathname === "/hook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handle(update, env).catch((e) => console.log("error", e && e.stack)));
      return new Response("ok");
    }

    return new Response("Perfecto Gym is running.");
  },

  // Evening check at 21:00 Tashkent: ask if today isn't logged yet.
  async scheduled(event, env, ctx) {
    if (!env.GYM) return;
    const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
    if (event.cron === "*/30 * * * *") {
      // One cron for everything: missed exits every 30 min, morning at 08:00, evening at 21:00.
      for (const chatId of chats) await watchSession(env, chatId).catch((e) => console.log("watch", e && e.stack));
      const t = new Date(Date.now() + 5 * 3600 * 1000);
      const h = t.getUTCHours(), m = t.getUTCMinutes();
      if (h === 8 && m < 30) {
        for (const chatId of chats) await morning(env, chatId).catch((e) => console.log("morning", e && e.stack));
        return;
      }
      if (!(h === 21 && m < 30)) return;
    } else if (event.cron === "0 3 * * *") {
      for (const chatId of chats) await morning(env, chatId).catch((e) => console.log("morning", e && e.stack));
      return;
    }
    const sunday = new Date(Date.now() + 5 * 3600 * 1000).getUTCDay() === 0;
    if (sunday) for (const chatId of chats) await weeklyReport(env, chatId).catch((e) => console.log("weekly", e && e.stack));
    for (const chatId of chats) {
      const days = await getJSON(env, `${chatId}:days`, {});
      if (days[today()]) continue;
      if (!isGymDay(await getSettings(env, chatId))) continue;
      await tg(env, "sendMessage", {
        chat_id: chatId,
        text: "Did you train today?",
        reply_markup: keyboard([[["Yes, I trained", "g_today"], ["Rest day", "g_rest"]]]),
      });
    }
  },
};

// ---------- routing ----------

async function handle(update, env) {
  if (!env.GYM) {
    const chatId = update.message?.chat.id || update.callback_query?.message.chat.id;
    if (chatId) await tg(env, "sendMessage", { chat_id: chatId, text: "Storage isn't set up yet: add the GYM KV binding in Cloudflare." });
    return;
  }

  if (update.message) {
    const msg = update.message;
    const chatId = msg.chat.id;
    await rememberChat(env, chatId, msg.from);
    const text = (msg.text || "").trim();

    if (text.startsWith("/")) {
      await env.GYM.delete(`${chatId}:awaiting`);
      return showMenu(env, chatId);
    }
    const awaiting = await env.GYM.get(`${chatId}:awaiting`);
    if (awaiting) return handleAnswer(env, chatId, awaiting, msg);

    const lift = parseLift(text);
    if (lift) await send(env, chatId, await logLift(env, chatId, lift));
    return showMenu(env, chatId);
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const msgId = cq.message.message_id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  await rememberChat(env, chatId, cq.from);

  if (data === "g_menu") return showMenu(env, chatId);
  if (data.startsWith("pl_")) return pickPlace(env, chatId, msgId, data.slice(3));
  if (data.startsWith("lv_")) return leaveAnswer(env, chatId, msgId, data.slice(3));
  if (data === "g_what") return send(env, chatId, await whatToTrain(env, chatId), { reply_markup: keyboard([[["Trained today", "g_today"], ["Menu", "g_menu"]]]) });
  if (data === "g_prog" || data.startsWith("pg_") || data.startsWith("lc_")) return progressAction(env, chatId, data);
  if (data.startsWith("st_")) return sendCalendar(env, chatId, data.slice(3), chatId, true);
  if (/^(g_friends|fc_|fa_|fy_|fn_|fr_|fp_|fcal_|frm_|fx_|fl_)/.test(data)) return friendsAction(env, chatId, data);
  if (data === "g_today") return startPicker(env, chatId, today());
  if (data === "g_missed") return showMissed(env, chatId);
  if (data.startsWith("md_")) return startPicker(env, chatId, data.slice(3));
  if (data.startsWith("mt_")) return togglePicker(env, chatId, msgId, data.slice(3));
  if (data === "g_month") return sendCalendar(env, chatId, today().slice(0, 7));
  if (data.startsWith("cal_")) return sendCalendar(env, chatId, data.slice(4));
  if (data === "g_fix") return showFixMenu(env, chatId);
  if (data.startsWith("del_")) {
    await send(env, chatId, await removeDay(env, chatId, data.slice(4)));
    return showMenu(env, chatId);
  }
  if (data === "g_undolift") {
    await send(env, chatId, await undoLift(env, chatId));
    return showMenu(env, chatId);
  }
  if (data === "g_settings" || /^(s|gt|ga|gr|gd|mr|ma|sc|ar|nc|tx|pa|prm|au|nt)_/.test(data)) {
    return settingsAction(env, chatId, msgId, data);
  }

  await send(env, chatId, await gymAction(env, chatId, data));
  if (data !== "g_lift") return showMenu(env, chatId);
}

function send(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", ...extra });
}

function showMenu(env, chatId) {
  return send(env, chatId, "<b>Gym</b>", { reply_markup: keyboard(GYM_MENU) });
}

function keyboard(rows) {
  return { inline_keyboard: rows.map((row) => row.map(([text, data]) => ({ text, callback_data: data }))) };
}

// ---------- data ----------

function today() {
  return new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10); // Tashkent date
}

function prettyDate(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  return `${parseInt(d.slice(8), 10)} ${MONTHS[parseInt(d.slice(5, 7), 10) - 1].slice(0, 3)}`;
}

async function getJSON(env, key, fallback) {
  const v = await env.GYM.get(key);
  return v ? JSON.parse(v) : fallback;
}

async function getSettings(env, chatId) {
  const s = await getJSON(env, `${chatId}:settings`, {});
  return JSON.parse(JSON.stringify({ ...DEFAULTS, ...s }));
}

async function saveSettings(env, chatId, s) {
  await env.GYM.put(`${chatId}:settings`, JSON.stringify(s));
}

// Old entries were "gym"/"rest" strings; new ones are { type, muscles }.
function dayInfo(v) {
  if (!v) return null;
  return typeof v === "string" ? { type: v, muscles: [] } : v;
}

async function rememberChat(env, chatId, from) {
  const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
  const isOwner = chats.length === 0 || chats[0] === chatId;
  if (!chats.includes(chatId)) {
    chats.push(chatId);
    await env.GYM.put("chats", JSON.stringify(chats));
  }
  if (from?.first_name && (await env.GYM.get(`${chatId}:name`)) !== from.first_name) {
    await env.GYM.put(`${chatId}:name`, from.first_name.slice(0, 30));
  }
  // Your history from before the bot belongs only to you (the first user), not to friends.
  if (isOwner && !(await env.GYM.get(`${chatId}:seeded`))) {
    const prs = await getJSON(env, `${chatId}:prs`, {});
    for (const [name, pr] of Object.entries(HISTORY.prs)) if (!prs[name]) prs[name] = pr;
    await env.GYM.put(`${chatId}:prs`, JSON.stringify(prs));
    await env.GYM.put(`${chatId}:prev`, String(HISTORY.sessions));
    await env.GYM.put(`${chatId}:seeded`, "1");
  }
}

// "bench 80 5", "squat 100x5", "Bench Press 62.5 kg 8"
function parseLift(text) {
  const m = text.trim().match(/^([a-zA-ZЀ-ӿ' ]+?)\s+(\d+(?:[.,]\d+)?)\s*(?:kg)?\s*(?:x|\*|\s)\s*(\d+)$/i);
  if (!m) return null;
  const name = m[1].trim().toLowerCase().replace(/\s+/g, " ");
  return { name: ALIASES[name] || name, kg: parseFloat(m[2].replace(",", ".")), reps: parseInt(m[3], 10) };
}

async function setDay(env, chatId, date, info) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const old = dayInfo(days[date]);
  if (info.type === "gym" || !old || old.type !== "gym") days[date] = info;
  await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
  return days;
}

function stats(days) {
  const t = today();
  const gymDays = Object.keys(days).filter((d) => dayInfo(days[d]).type === "gym").sort();
  const thisMonth = gymDays.filter((d) => d.startsWith(t.slice(0, 7)));
  const weekAgo = new Date(Date.parse(t) - 6 * 86400000).toISOString().slice(0, 10);
  const thisWeek = gymDays.filter((d) => d >= weekAgo);
  let streak = 0; // consecutive 7-day blocks (ending today) with at least one session
  for (let w = 0; w < 52; w++) {
    const end = new Date(Date.parse(t) - w * 7 * 86400000).toISOString().slice(0, 10);
    const start = new Date(Date.parse(t) - (w * 7 + 6) * 86400000).toISOString().slice(0, 10);
    if (gymDays.some((d) => d >= start && d <= end)) streak++;
    else break;
  }
  return { gymDays, thisMonth, thisWeek, streak };
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// ---------- logging a day with muscle groups ----------

async function startPicker(env, chatId, date) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const existing = dayInfo(days[date]);
  const pending = { date, muscles: existing?.type === "gym" ? existing.muscles || [] : [], place: existing?.place || "" };
  await env.GYM.put(`${chatId}:pending`, JSON.stringify(pending));
  const s = await getSettings(env, chatId);
  const label = date === today() ? "today" : `on ${prettyDate(date)}`;
  return send(env, chatId, `What did you train ${label}? Pick up to 3, then Done.`, { reply_markup: pickerKeyboard(s.muscles, pending.muscles) });
}

function pickerKeyboard(muscles, chosen) {
  const rows = [];
  for (let i = 0; i < muscles.length; i += 2) {
    rows.push(muscles.slice(i, i + 2).map((m, j) => [`${chosen.includes(m) ? "✓ " : ""}${m}`, `mt_${i + j}`]));
  }
  rows.push([["Done", "mt_done"], ["Skip muscles", "mt_skip"]]);
  return keyboard(rows);
}

async function togglePicker(env, chatId, msgId, arg) {
  const pending = await getJSON(env, `${chatId}:pending`, null);
  if (!pending) return showMenu(env, chatId);
  const s = await getSettings(env, chatId);

  if (arg === "done" || arg === "skip") {
    pending.muscles = arg === "skip" ? [] : s.muscles.filter((m) => pending.muscles.includes(m));
    await env.GYM.put(`${chatId}:pending`, JSON.stringify(pending));
    await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    if (pending.auto) return finishDay(env, chatId, pending, pending.place); // place already known from auto check-in
    return send(env, chatId, "Where did you train?", { reply_markup: placeKeyboard(s.places) });
  }

  const m = s.muscles[parseInt(arg, 10)];
  if (m && !pending.muscles.includes(m) && pending.muscles.length >= 3) {
    return send(env, chatId, "You can pick up to 3 muscle groups per day. Untick one first.");
  }
  if (m) pending.muscles = pending.muscles.includes(m) ? pending.muscles.filter((x) => x !== m) : [...pending.muscles, m];
  await env.GYM.put(`${chatId}:pending`, JSON.stringify(pending));
  return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: pickerKeyboard(s.muscles, pending.muscles) });
}

function placeKeyboard(places) {
  const rows = [];
  for (let i = 0; i < places.length; i += 2) rows.push(places.slice(i, i + 2).map((p, j) => [p, `pl_${i + j}`]));
  rows.push([["New place", "pl_new"], ["Skip", "pl_skip"]]);
  return keyboard(rows);
}

async function pickPlace(env, chatId, msgId, arg) {
  const pending = await getJSON(env, `${chatId}:pending`, null);
  if (!pending) return showMenu(env, chatId);
  const s = await getSettings(env, chatId);
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  if (arg === "new") {
    await env.GYM.put(`${chatId}:awaiting`, "place_new");
    return send(env, chatId, "Send the name of the place, for example <code>Fitness Park Chilonzor</code>. I'll remember it for next time.");
  }
  return finishDay(env, chatId, pending, arg === "skip" ? "" : s.places[parseInt(arg, 10)] || "");
}

async function finishDay(env, chatId, pending, place) {
  const s = await getSettings(env, chatId);
  const old = dayInfo((await getJSON(env, `${chatId}:days`, {}))[pending.date]);
  const info = { type: "gym", muscles: pending.muscles || [] };
  if (place) info.place = place;
  if (old?.minutes) info.minutes = old.minutes;
  const days = await setDay(env, chatId, pending.date, info);
  await env.GYM.delete(`${chatId}:pending`);
  const st = stats(days);
  const what = info.muscles.length ? ` (${info.muscles.join(", ")})` : "";
  const where = place ? ` at ${place}` : "";
  await send(env, chatId, `Logged ${pending.date === today() ? "today" : prettyDate(pending.date)} as a gym day${esc(what + where)}.\nThis month: ${st.thisMonth.length} / ${s.goal}. This week: ${plural(st.thisWeek.length, "session")}.\nWeekly streak: ${plural(st.streak, "week")} in a row.`);
  await afterGymDay(env, chatId);
  return showMenu(env, chatId);
}

// ---------- auto check-in ----------

function fmtMinutes(min) {
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

function tashkentTime(ts) {
  return new Date(ts + 5 * 3600 * 1000).toISOString().slice(11, 16);
}

async function checkin(env, chatId, event, place) {
  const now = Date.now();
  const session = await getJSON(env, `${chatId}:session`, null);

  if (event === "arrive") {
    if (session && now - session.start < 5 * 3600 * 1000 && session.place === place) return; // already inside
    await env.GYM.put(`${chatId}:session`, JSON.stringify({ place, start: now }));
    const s = await getSettings(env, chatId);
    if (!s.places.includes(place)) { s.places.push(place); await saveSettings(env, chatId, s); }
    return tg(env, "sendMessage", { chat_id: chatId, text: `Checked in at ${place} (${tashkentTime(now)}). Have a good session.`, disable_notification: true });
  }

  if (event === "leave") {
    if (!session) return;
    return finishSession(env, chatId, session, now);
  }
}

// Closes an open check-in. endTs = when you left.
async function finishSession(env, chatId, session, endTs) {
  {
    const now = endTs;
    await env.GYM.delete(`${chatId}:session`);
    const minutes = Math.round((now - session.start) / 60000);
    if (minutes < 15) {
      return tg(env, "sendMessage", { chat_id: chatId, text: `You were near ${session.place} for ${minutes} min. Not counted as a workout.`, disable_notification: true });
    }
    if (minutes > 5 * 60) {
      return send(env, chatId, `Your check-in at ${esc(session.place)} lasted over 5 hours, so I didn't count it (probably a missed exit). Log the day by hand if you trained.`);
    }
    const date = new Date(session.start + 5 * 3600 * 1000).toISOString().slice(0, 10);
    const days = await getJSON(env, `${chatId}:days`, {});
    const old = dayInfo(days[date]);
    days[date] = {
      type: "gym",
      muscles: old?.type === "gym" ? old.muscles || [] : [],
      place: session.place,
      minutes: (old?.minutes || 0) + minutes,
    };
    await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
    const s = await getSettings(env, chatId);
    const pending = { date, muscles: days[date].muscles, place: session.place, auto: true };
    await env.GYM.put(`${chatId}:pending`, JSON.stringify(pending));
    await afterGymDay(env, chatId);
    return send(env, chatId, `Session at ${esc(session.place)}: <b>${fmtMinutes(minutes)}</b> (${tashkentTime(session.start)} to ${tashkentTime(now)}).\nLogged as a gym day. What did you train? Pick up to 3, then Done.`, { reply_markup: pickerKeyboard(s.muscles, pending.muscles) });
  }
}

// If the iPhone "Leave" automation doesn't fire, ask after 2 hours, then every hour.
async function watchSession(env, chatId) {
  const session = await getJSON(env, `${chatId}:session`, null);
  if (!session) return;
  const now = Date.now();
  const mins = Math.round((now - session.start) / 60000);
  if (mins > 5 * 60) {
    await env.GYM.delete(`${chatId}:session`);
    return send(env, chatId, `Your check-in at ${esc(session.place)} from ${tashkentTime(session.start)} was never closed, so I removed it. If you trained, log the day from the menu.`);
  }
  const nextAsk = session.asked ? session.asked + 60 * 60000 : session.start + 120 * 60000;
  if (now < nextAsk) return;
  session.asked = now;
  await env.GYM.put(`${chatId}:session`, JSON.stringify(session));
  return send(env, chatId, `Still at ${esc(session.place)}? You checked in at ${tashkentTime(session.start)}, ${fmtMinutes(mins)} ago. If you already left, tell me when.`, {
    reply_markup: keyboard([
      [["Left just now", "lv_0"], ["30 min ago", "lv_30"]],
      [["1 hour ago", "lv_60"], ["Still training", "lv_stay"]],
      [["Not a workout", "lv_no"]],
    ]),
  });
}

async function leaveAnswer(env, chatId, msgId, x) {
  const session = await getJSON(env, `${chatId}:session`, null);
  const done = (text) => tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, text });
  if (!session) return done("This check-in is already closed.");
  if (x === "stay") {
    session.asked = Date.now();
    await env.GYM.put(`${chatId}:session`, JSON.stringify(session));
    return done("Okay, keep going. I'll ask again in an hour.");
  }
  if (x === "no") {
    await env.GYM.delete(`${chatId}:session`);
    return done("Okay, not counted.");
  }
  const end = Math.max(session.start, Date.now() - (parseInt(x, 10) || 0) * 60000);
  await done(`Left at ${tashkentTime(end)}.`);
  return finishSession(env, chatId, session, end);
}

async function checkinKey(env, chatId) {
  let key = await env.GYM.get(`${chatId}:ckey`);
  if (!key) {
    const r = crypto.getRandomValues(new Uint8Array(18));
    key = [...r].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.GYM.put(`${chatId}:ckey`, key);
    await env.GYM.put(`ckey:${key}`, String(chatId));
  }
  return key;
}

async function showMissed(env, chatId) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const t = Date.parse(today());
  const options = [];
  for (let i = 1; i <= 10; i++) {
    const d = new Date(t - i * 86400000).toISOString().slice(0, 10);
    if (dayInfo(days[d])?.type !== "gym") options.push(d);
  }
  const rows = [];
  for (let i = 0; i < options.length; i += 3) rows.push(options.slice(i, i + 3).map((d) => [prettyDate(d), `md_${d}`]));
  rows.push([["Back", "g_menu"]]);
  return send(env, chatId, "Which day did you train but forget to log?", { reply_markup: keyboard(rows) });
}

// ---------- simple actions ----------

async function gymAction(env, chatId, action) {
  if (action === "g_rest") {
    await setDay(env, chatId, today(), { type: "rest", muscles: [] });
    return "Rest day logged. Recover well.";
  }
  if (action === "g_lift") {
    return "Send your top set like this:\n<code>bench 80 5</code>\n(exercise, kg, reps). Also works: <code>squat 100x5</code>\nI'll tell you if it's a new personal record.";
  }
  if (action === "g_prs") {
    const prs = await getJSON(env, `${chatId}:prs`, {});
    const names = Object.keys(prs).sort();
    if (!names.length) return "No lifts logged yet. Tap 'Log a lift' to start.";
    return "<b>Personal records</b>\n" + names.map((n) => `${esc(n)}: ${prs[n].kg} kg x ${prs[n].reps} (${prettyDate(prs[n].date)})`).join("\n");
  }
  return "Unknown action.";
}

async function logLift(env, chatId, lift) {
  const days = await getJSON(env, `${chatId}:days`, {});
  if (dayInfo(days[today()])?.type !== "gym") {
    await setDay(env, chatId, today(), { type: "gym", muscles: [] });
    await afterGymDay(env, chatId);
  }
  const lifts = await getJSON(env, `${chatId}:lifts`, []);
  lifts.push({ ...lift, date: today() });
  await env.GYM.put(`${chatId}:lifts`, JSON.stringify(lifts.slice(-1000)));

  const prs = await getJSON(env, `${chatId}:prs`, {});
  const old = prs[lift.name];
  const isPR = !old || lift.kg > old.kg || (lift.kg === old.kg && lift.reps > old.reps);
  let text = `Saved: ${esc(lift.name)} ${lift.kg} kg x ${lift.reps}.`;
  if (isPR) {
    prs[lift.name] = { kg: lift.kg, reps: lift.reps, date: today() };
    await env.GYM.put(`${chatId}:prs`, JSON.stringify(prs));
    text += old ? `\n<b>New PR!</b> Previous best: ${old.kg} kg x ${old.reps} (${prettyDate(old.date)}).` : "\nFirst entry for this lift, so it's your PR for now.";
  } else {
    text += `\nYour PR is ${old.kg} kg x ${old.reps} (${prettyDate(old.date)}).`;
  }
  return text;
}

// ---------- fixing mistakes ----------

async function showFixMenu(env, chatId) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const recent = Object.keys(days).sort().reverse().slice(0, 8);
  const rows = [];
  for (let i = 0; i < recent.length; i += 2) {
    rows.push(recent.slice(i, i + 2).map((d) => [`Remove ${prettyDate(d)}${dayInfo(days[d]).type === "rest" ? " (rest)" : ""}`, `del_${d}`]));
  }
  rows.push([["Remove last lift", "g_undolift"]]);
  rows.push([["Back", "g_menu"]]);
  const text = recent.length
    ? "Tap a day to remove it, or remove the last lift you sent.\nTo change the muscles of a day, use 'Add a missed day' or 'Trained today' again."
    : "No days logged yet. You can still remove the last lift.";
  return send(env, chatId, text, { reply_markup: keyboard(rows) });
}

async function removeDay(env, chatId, date) {
  const days = await getJSON(env, `${chatId}:days`, {});
  if (!days[date]) return `${prettyDate(date)} wasn't logged.`;
  delete days[date];
  await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
  return `Removed ${prettyDate(date)}. This month now: ${plural(stats(days).thisMonth.length, "session")}.`;
}

async function undoLift(env, chatId) {
  const lifts = await getJSON(env, `${chatId}:lifts`, []);
  const last = lifts.pop();
  if (!last) return "No lifts to remove.";
  await env.GYM.put(`${chatId}:lifts`, JSON.stringify(lifts));
  const prs = JSON.parse(JSON.stringify(HISTORY.prs));
  for (const l of lifts) {
    const p = prs[l.name];
    if (!p || l.kg > p.kg || (l.kg === p.kg && l.reps > p.reps)) prs[l.name] = { kg: l.kg, reps: l.reps, date: l.date };
  }
  await env.GYM.put(`${chatId}:prs`, JSON.stringify(prs));
  return `Removed: ${esc(last.name)} ${last.kg} kg x ${last.reps} (${prettyDate(last.date)}).`;
}

// ---------- settings ----------

const PROMPTS = {
  goal: "Send your monthly workout goal as a number, for example <code>14</code>.",
  goal_add: "Send the new goal, for example <code>Bench 100 kg by March</code>.",
  muscle: "Send the name of the muscle group to add, for example <code>Glutes</code>.",
  place: "Send the name of the place to add, for example <code>Fitness Park Chilonzor</code>.",
  note: "Send the note for this month. It shows in the Notes box on the calendar.",
  title: "Send the new title (top of the picture), for example <code>GYM LOG</code>.",
  tagline: "Send the new line under the title, for example <code>DISCIPLINE • CONSISTENCY • RESULTS</code>.",
  motto: "Send the new motto (bottom left). Use a new line to split it in two.",
  art: "Send me a picture now. It goes on the top left of the calendar.",
};

async function ask(env, chatId, what) {
  await env.GYM.put(`${chatId}:awaiting`, what);
  return send(env, chatId, PROMPTS[what] + "\nOr send /cancel.");
}

async function settingsAction(env, chatId, msgId, data) {
  const s = await getSettings(env, chatId);

  if (data === "g_settings") {
    return send(env, chatId, `<b>Settings</b>\nMonthly goal: ${s.goal}\nColor: ${COLORS.find((c) => c[1] === s.accent)?.[0] || s.accent}\nSide picture: ${s.art === "default" ? "character" : s.art ? "your photo" : "none"}`, { reply_markup: keyboard(SETTINGS_MENU) });
  }
  if (data === "s_goal") return ask(env, chatId, "goal");
  if (data === "s_note") {
    const ym = today().slice(0, 7);
    const current = s.notes[ym] ? `Current note: ${esc(s.notes[ym])}\n\n` : "";
    await env.GYM.put(`${chatId}:awaiting`, "note");
    return send(env, chatId, current + PROMPTS.note + "\nOr send /cancel.", { reply_markup: keyboard([[["Clear note", "nc_"]], [["Back", "g_settings"]]]) });
  }
  if (data === "nc_") {
    delete s.notes[today().slice(0, 7)];
    await saveSettings(env, chatId, s);
    await env.GYM.delete(`${chatId}:awaiting`);
    return send(env, chatId, "Note cleared.", { reply_markup: keyboard(SETTINGS_MENU) });
  }
  if (data === "s_text") {
    return send(env, chatId, `<b>Title:</b> ${esc(s.title)}\n<b>Line under title:</b> ${esc(s.tagline)}\n<b>Motto:</b> ${esc(s.motto).replace("\n", " / ")}`, {
      reply_markup: keyboard([[["Change title", "tx_title"], ["Change line", "tx_tagline"]], [["Change motto", "tx_motto"]], [["Back", "g_settings"]]]),
    });
  }
  if (data.startsWith("tx_")) return ask(env, chatId, data.slice(3));
  if (data === "s_color") {
    const rows = [];
    for (let i = 0; i < COLORS.length; i += 3) rows.push(COLORS.slice(i, i + 3).map(([n, hex]) => [`${s.accent === hex ? "✓ " : ""}${n}`, `sc_${hex}`]));
    rows.push([["Back", "g_settings"]]);
    return send(env, chatId, "Pick the main color of the calendar:", { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("sc_")) {
    s.accent = data.slice(3);
    await saveSettings(env, chatId, s);
    return send(env, chatId, `Color set to ${COLORS.find((c) => c[1] === s.accent)?.[0]}. Tap This month to see it.`, { reply_markup: keyboard(SETTINGS_MENU) });
  }
  if (data === "s_art") {
    await env.GYM.put(`${chatId}:awaiting`, "art");
    return send(env, chatId, PROMPTS.art + "\nOr send /cancel.", { reply_markup: keyboard([[["Use the character", "ar_d"], ["No picture", "ar_"]], [["Back", "g_settings"]]]) });
  }
  if (data === "ar_" || data === "ar_d") {
    s.art = data === "ar_d" ? "default" : null;
    await saveSettings(env, chatId, s);
    await env.GYM.delete(`${chatId}:awaiting`);
    return send(env, chatId, data === "ar_d" ? "Back to the character." : "Picture removed.", { reply_markup: keyboard(SETTINGS_MENU) });
  }
  if (data === "s_goals") return showGoals(env, chatId, s);
  if (data.startsWith("gt_")) {
    const g = s.goals[parseInt(data.slice(3), 10)];
    if (g) g.done = !g.done;
    await saveSettings(env, chatId, s);
    return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: goalsKeyboard(s) });
  }
  if (data === "ga_") return ask(env, chatId, "goal_add");
  if (data === "gr_") {
    const rows = s.goals.map((g, i) => [[`Remove: ${g.text}`.slice(0, 60), `gd_${i}`]]);
    rows.push([["Back", "s_goals"]]);
    return send(env, chatId, "Which goal should I remove?", { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("gd_")) {
    s.goals.splice(parseInt(data.slice(3), 10), 1);
    await saveSettings(env, chatId, s);
    return showGoals(env, chatId, s);
  }
  if (data === "s_muscles") {
    const rows = s.muscles.map((m, i) => [[`Remove ${m}`, `mr_${i}`]]);
    rows.push([["Add a muscle group", "ma_"]]);
    rows.push([["Back", "g_settings"]]);
    return send(env, chatId, `These are the buttons you pick from when you log a day:\n${esc(s.muscles.join(", "))}`, { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("mr_")) {
    s.muscles.splice(parseInt(data.slice(3), 10), 1);
    await saveSettings(env, chatId, s);
    return settingsAction(env, chatId, msgId, "s_muscles");
  }
  if (data === "ma_") return ask(env, chatId, "muscle");
  if (data === "s_places") {
    const rows = s.places.map((p, i) => [[`Remove ${p}`.slice(0, 60), `prm_${i}`]]);
    rows.push([["Add a place", "pa_"]]);
    rows.push([["Back", "g_settings"]]);
    return send(env, chatId, s.places.length ? `Your places:\n${esc(s.places.join("\n"))}` : "No places yet. Add the gyms you usually go to.", { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("prm_")) {
    s.places.splice(parseInt(data.slice(4), 10), 1);
    await saveSettings(env, chatId, s);
    return settingsAction(env, chatId, msgId, "s_places");
  }
  if (data === "pa_") return ask(env, chatId, "place");
  if (data === "s_days") data = "s_notif";
  if (data === "s_notif" || data.startsWith("nt_")) {
    if (data.startsWith("nt_")) {
      const k = data.slice(3);
      if (["morning", "nudges", "weekly"].includes(k)) s[k] = s[k] === false;
      if (/^d\d$/.test(k)) {
        const wd = +k[1];
        s.gymDays = s.gymDays.includes(wd) ? s.gymDays.filter((x) => x !== wd) : [...s.gymDays, wd].sort();
      }
      await saveSettings(env, chatId, s);
    }
    const on = (k) => (s[k] === false ? "Off" : "On");
    const order = [1, 2, 3, 4, 5, 6, 0];
    const dayBtn = (wd) => [`${s.gymDays.includes(wd) ? "✓ " : ""}${WEEKDAYS[wd]}`, `nt_d${wd}`];
    const kb = keyboard([
      order.slice(0, 4).map(dayBtn),
      order.slice(4).map(dayBtn),
      [[`8:00 what to train: ${on("morning")}`, "nt_morning"]],
      [[`Friend nudges: ${on("nudges")}`, "nt_nudges"]],
      [[`Sunday report: ${on("weekly")}`, "nt_weekly"]],
      [["Back", "g_settings"]],
    ]);
    if (data.startsWith("nt_")) return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: kb });
    return send(env, chatId, "<b>Gym days</b> (top two rows): the 8:00 suggestion and the 21:00 check only come on these days. Tap a day to switch it.\n\nBelow: turn each message on or off. The Sunday report comes every Sunday.", { reply_markup: kb });
  }
  if (data === "s_auto") {
    if (!s.places.length) return send(env, chatId, "Add your gym first in Settings > Places, then come back here.", { reply_markup: keyboard([[["Places", "s_places"]], [["Back", "g_settings"]]]) });
    const rows = s.places.map((p, i) => [[p, `au_${i}`]]);
    rows.push([["Back", "g_settings"]]);
    return send(env, chatId, "Which gym do you want automatic check-in for?", { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("au_")) {
    const place = s.places[parseInt(data.slice(3), 10)];
    if (!place) return settingsAction(env, chatId, msgId, "s_auto");
    const key = await checkinKey(env, chatId);
    const host = env.PUBLIC_URL || (await env.GYM.get("public_url")) || "";
    const base = `${host}/checkin?k=${key}&p=${encodeURIComponent(place)}`;
    return send(env, chatId,
      `<b>Auto check-in for ${esc(place)}</b>\n\n` +
      `<b>Arrive link</b> (tap to copy):\n<code>${base}&e=arrive</code>\n\n` +
      `<b>Leave link</b>:\n<code>${base}&e=leave</code>\n\n` +
      `In the iPhone Shortcuts app:\n` +
      `1. Automation > + > <b>Arrive</b>. Location: search <b>${esc(place)}</b>, set the radius to 100 m. Choose <b>Run Immediately</b>.\n` +
      `2. New Blank Automation > add <b>Get Contents of URL</b> > paste the Arrive link > Done.\n` +
      `3. Do the same with <b>Leave</b> and the Leave link.\n\n` +
      `Visits under 15 minutes are ignored. Keep these links private.`,
      { reply_markup: keyboard([[["Back", "g_settings"]]]) });
  }
  return showMenu(env, chatId);
}

function goalsKeyboard(s) {
  const rows = s.goals.map((g, i) => [[`${g.done ? "✓ " : "○ "}${g.text}`.slice(0, 60), `gt_${i}`]]);
  rows.push([["Add goal", "ga_"], ["Remove goal", "gr_"]]);
  rows.push([["Back", "g_settings"]]);
  return keyboard(rows);
}

function showGoals(env, chatId, s) {
  return send(env, chatId, "Your goals. Tap one to tick it done (or undo).", { reply_markup: goalsKeyboard(s) });
}

async function handleAnswer(env, chatId, what, msg) {
  const s = await getSettings(env, chatId);
  const text = (msg.text || "").trim();
  let reply;

  if (what === "place_new") {
    if (!text) return send(env, chatId, "Send the place name as text, or /cancel.");
    const name = text.slice(0, 30);
    if (!s.places.includes(name)) s.places.push(name);
    await saveSettings(env, chatId, s);
    await env.GYM.delete(`${chatId}:awaiting`);
    const pending = await getJSON(env, `${chatId}:pending`, null);
    if (!pending) return showMenu(env, chatId);
    return finishDay(env, chatId, pending, name);
  }
  if (what === "weight") {
    const kg = parseFloat(text.replace(",", "."));
    if (!(kg > 25 && kg < 300)) return send(env, chatId, "Send your weight as a number in kg, for example 72.5, or /cancel.");
    const w = await getJSON(env, `${chatId}:weights`, {});
    const dates = Object.keys(w).sort();
    const prev = dates.length ? w[dates[dates.length - 1]] : null;
    w[today()] = Math.round(kg * 10) / 10;
    await env.GYM.put(`${chatId}:weights`, JSON.stringify(w));
    await env.GYM.delete(`${chatId}:awaiting`);
    const d = prev !== null ? Math.round((w[today()] - prev) * 10) / 10 : null;
    return send(env, chatId, `Saved: ${w[today()]} kg${d !== null ? ` (${d > 0 ? "+" : ""}${d} kg since last time)` : ""}.`, { reply_markup: keyboard(PROGRESS_MENU) });
  }
  if (what === "photo") {
    const photo = msg.photo?.[msg.photo.length - 1];
    if (!photo) return send(env, chatId, "That wasn't a photo. Send a picture, or /cancel.");
    const photos = await getJSON(env, `${chatId}:photos`, []);
    photos.push({ date: today(), file_id: photo.file_id });
    await env.GYM.put(`${chatId}:photos`, JSON.stringify(photos.slice(-200)));
    await env.GYM.delete(`${chatId}:awaiting`);
    return send(env, chatId, `Progress photo saved (${plural(photos.length, "photo")} so far).`, { reply_markup: keyboard(PROGRESS_MENU) });
  }
  if (what === "friend_code") {
    await env.GYM.delete(`${chatId}:awaiting`);
    return addFriendByCode(env, chatId, text);
  }

  if (what === "art") {
    const photo = msg.photo?.[msg.photo.length - 1];
    if (!photo) return send(env, chatId, "That wasn't a picture. Send a photo, or /cancel.");
    s.art = photo.file_id;
    reply = "Picture saved. Tap This month to see it on the calendar.";
  } else if (!text) {
    return send(env, chatId, "Send it as text, or /cancel.");
  } else if (what === "goal") {
    const n = parseInt(text, 10);
    if (!(n > 0 && n <= 31)) return send(env, chatId, "Send a number between 1 and 31, or /cancel.");
    s.goal = n;
    reply = `Monthly goal set to ${n}.`;
  } else if (what === "goal_add") {
    s.goals.push({ text: text.slice(0, 60), done: false });
    s.goals = s.goals.slice(-8);
    reply = "Goal added.";
  } else if (what === "muscle") {
    const name = text.slice(0, 16);
    if (!s.muscles.includes(name)) s.muscles.push(name);
    reply = `${esc(name)} added.`;
  } else if (what === "place") {
    const name = text.slice(0, 30);
    if (!s.places.includes(name)) s.places.push(name);
    reply = `${esc(name)} added to your places.`;
  } else if (what === "note") {
    s.notes = { ...s.notes, [today().slice(0, 7)]: text.slice(0, 300) };
    reply = "Note saved for this month.";
  } else if (["title", "tagline", "motto"].includes(what)) {
    s[what] = text.slice(0, what === "title" ? 20 : 60);
    reply = "Saved.";
  } else {
    reply = "Done.";
  }

  await saveSettings(env, chatId, s);
  await env.GYM.delete(`${chatId}:awaiting`);
  return send(env, chatId, reply, { reply_markup: keyboard(SETTINGS_MENU) });
}

// ---------- calendar picture ----------

// ownerId: whose gym log to draw. toChat: who receives it (different when viewing a friend).
async function sendCalendar(env, ownerId, ym, toChat = ownerId, story = false) {
  const chatId = toChat;
  const friend = ownerId !== toChat;
  const days = await getJSON(env, `${ownerId}:days`, {});
  const s = await getSettings(env, ownerId);
  const [y, m] = ym.split("-").map(Number);
  const st = stats(days);
  const before = parseInt((await env.GYM.get(`${ownerId}:prev`)) || "0", 10);
  const monthDays = {};
  for (const d of Object.keys(days)) if (d.startsWith(ym)) monthDays[+d.slice(8)] = dayInfo(days[d]);
  const sessions = Object.values(monthDays).filter((v) => v.type === "gym").length;
  const isNow = ym === today().slice(0, 7);

  // recent places: newest first, with how many times this month
  const places = [];
  for (const d of Object.keys(days).sort().reverse()) {
    const p = dayInfo(days[d]).place;
    if (p && !places.some((x) => x.name === p)) places.push({ name: p, count: 0 });
    if (places.length >= 4) break;
  }
  for (const v of Object.values(monthDays)) {
    const hit = places.find((x) => x.name === v.place);
    if (hit) hit.count++;
  }

  const name = friend ? (await env.GYM.get(`${ownerId}:name`)) || "Friend" : "";
  let caption = `${friend ? `<b>${esc(name)}</b> | ` : ""}<b>${MONTHS[m - 1]} ${y}</b>: ${sessions} / ${s.goal} workouts`;
  if (isNow) caption += `\nThis week: ${st.thisWeek.length}. Weekly streak: ${plural(st.streak, "week")}.`;
  caption += `\nTotal all time: ${st.gymDays.length + before}` + (before ? ` (${before} before the bot).` : ".");
  const minutesMonth = Object.values(monthDays).reduce((n, v) => n + (v.minutes || 0), 0);
  const timedDays = Object.values(monthDays).filter((v) => v.minutes).length;
  if (minutesMonth) caption += `\nTime in the gym: ${fmtMinutes(minutesMonth)} (average ${fmtMinutes(Math.round(minutesMonth / timedDays))}).`;
  if (places.length) caption += `\nRecent places: ${esc(places.map((p) => p.name).join(", "))}.`;

  const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  const calCb = (x) => (friend ? `fcal_${ownerId}_${x}` : `cal_${x}`);
  const nav = [[[`< ${MONTHS[+prev.slice(5) - 1].slice(0, 3)}`, calCb(prev)]]];
  if (next <= today().slice(0, 7)) nav[0].push([`${MONTHS[+next.slice(5) - 1].slice(0, 3)} >`, calCb(next)]);
  if (friend) nav.push([[`${name}'s PRs`.slice(0, 40), `fp_${ownerId}`], ["Friends", "g_friends"]]);
  else nav.push(story ? [["Normal size", `cal_${ym}`], ["Menu", "g_menu"]] : [["Story size", `st_${ym}`], ["Menu", "g_menu"]]);

  let png = null;
  const designed = env.CF_ACCOUNT_ID && env.CF_API_TOKEN;
  if (designed) {
    await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_photo" });
    const artKey = s.art === "default" ? DEFAULT_ART : s.art;
    const champion = await lastMonthChampion(env, ownerId, ym);
    const html = (story ? storyHTML : calendarHTML)({
      year: y, month: m, monthDays, settings: s, sessions, places, minutesMonth, champion,
      todayNum: isNow ? +today().slice(8) : 0,
      total: st.gymDays.length + before, streak: st.streak, art: "__ART__",
    });
    // Same data = same picture, so reuse it instead of drawing again.
    const cacheKey = `img:${await sha256(html + "|" + (artKey || ""))}`;
    const cached = await env.GYM.get(cacheKey, "arrayBuffer");
    if (cached) {
      png = new Uint8Array(cached);
    } else {
      const art = s.art === "default" ? DEFAULT_ART : s.art ? await telegramImageDataUrl(env, s.art) : null;
      png = await screenshot(env, html.replace("__ART__", art || ""), story ? 1080 : 1536, story ? 1920 : 1024);
      if (png) await env.GYM.put(cacheKey, png, { expirationTtl: 60 * 60 * 24 * 30 });
    }
    if (!png) {
      return send(env, chatId, caption + "\n\nCouldn't draw the picture right now (Cloudflare's free limit). Try again in a minute.", { reply_markup: keyboard(nav) });
    }
  }
  if (!png) {
    const gym = new Set(Object.keys(monthDays).filter((d) => monthDays[d].type === "gym").map(Number));
    const rest = new Set(Object.keys(monthDays).filter((d) => monthDays[d].type === "rest").map(Number));
    png = await calendarPNG(y, m, gym, rest, isNow ? +today().slice(8) : 0);
  }

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("reply_markup", JSON.stringify(keyboard(nav)));
  form.append("photo", new Blob([png], { type: "image/png" }), "calendar.png");
  const json = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json();
  if (!json.ok) await send(env, chatId, caption, { reply_markup: keyboard(nav) });
}

// ---------- friends ----------

async function myCode(env, chatId) {
  let code = await env.GYM.get(`${chatId}:code`);
  if (!code) {
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const r = crypto.getRandomValues(new Uint8Array(6));
    code = [...r].map((b) => abc[b % abc.length]).join("");
    await env.GYM.put(`${chatId}:code`, code);
    await env.GYM.put(`code:${code}`, String(chatId));
  }
  return code;
}

async function addFriendByCode(env, chatId, text) {
  const code = text.trim().toUpperCase().replace(/\s+/g, "");
  const otherId = parseInt((await env.GYM.get(`code:${code}`)) || "0", 10);
  if (!otherId) return send(env, chatId, "No one has that code. Check it and try again from Friends > Add a friend.", { reply_markup: keyboard([[["Friends", "g_friends"]]]) });
  if (otherId === chatId) return send(env, chatId, "That's your own code.", { reply_markup: keyboard([[["Friends", "g_friends"]]]) });
  const mine = await getJSON(env, `${chatId}:friends`, []);
  if (mine.includes(otherId)) return send(env, chatId, "You're already friends.", { reply_markup: keyboard([[["Friends", "g_friends"]]]) });
  const myName = (await env.GYM.get(`${chatId}:name`)) || "Someone";
  await send(env, otherId, `<b>${esc(myName)}</b> wants to be gym friends. You'll both see each other's calendar and PRs.`, {
    reply_markup: keyboard([[["Accept", `fy_${chatId}`], ["Decline", `fn_${chatId}`]]]),
  });
  return send(env, chatId, "Request sent. I'll tell you when they accept.", { reply_markup: keyboard([[["Menu", "g_menu"]]]) });
}

async function friendsAction(env, chatId, data) {
  const friends = await getJSON(env, `${chatId}:friends`, []);
  const back = [["Friends", "g_friends"]];

  if (data === "g_friends") {
    const rows = [];
    for (const id of friends) rows.push([[`See ${(await env.GYM.get(`${id}:name`)) || "friend"}`.slice(0, 40), `fr_${id}`]]);
    if (friends.length) rows.push([["Leaderboard", "fl_"]]);
    rows.push([["My friend code", "fc_"], ["Add a friend", "fa_"]]);
    if (friends.length) rows.push([["Remove a friend", "frm_"]]);
    rows.push([["Back", "g_menu"]]);
    const text = friends.length
      ? "<b>Friends</b>\nTap a friend to see their calendar."
      : "<b>Friends</b>\nNo friends yet. Your friend opens this bot, taps Friends > My friend code and sends you the code. Then you tap Add a friend and type it.";
    return send(env, chatId, text, { reply_markup: keyboard(rows) });
  }
  if (data === "fc_") {
    const code = await myCode(env, chatId);
    return send(env, chatId, `Your friend code: <code>${code}</code>\nSend it to your friend. They open @${(await tg(env, "getMe", {})).result?.username || "this bot"}, tap Friends > Add a friend and type it.`, { reply_markup: keyboard([back]) });
  }
  if (data === "fa_") {
    await env.GYM.put(`${chatId}:awaiting`, "friend_code");
    return send(env, chatId, "Send your friend's code (6 letters and numbers). Or send /cancel.");
  }
  if (data.startsWith("fy_") || data.startsWith("fn_")) {
    const otherId = parseInt(data.slice(3), 10);
    const myName = (await env.GYM.get(`${chatId}:name`)) || "Your friend";
    if (data.startsWith("fn_")) {
      await send(env, otherId, `${esc(myName)} declined the friend request.`);
      return send(env, chatId, "Declined.", { reply_markup: keyboard([[["Menu", "g_menu"]]]) });
    }
    for (const [a, b] of [[chatId, otherId], [otherId, chatId]]) {
      const list = await getJSON(env, `${a}:friends`, []);
      if (!list.includes(b)) list.push(b);
      await env.GYM.put(`${a}:friends`, JSON.stringify(list));
    }
    const otherName = (await env.GYM.get(`${otherId}:name`)) || "your friend";
    await send(env, otherId, `${esc(myName)} accepted. You're gym friends now.`, { reply_markup: keyboard([[[`See ${myName}`.slice(0, 40), `fr_${chatId}`]]]) });
    return send(env, chatId, `You're gym friends with ${esc(otherName)} now.`, { reply_markup: keyboard([[[`See ${otherName}`.slice(0, 40), `fr_${otherId}`]], [["Menu", "g_menu"]]]) });
  }
  if (data === "fl_") {
    const ym = today().slice(0, 7);
    const board = await monthBoard(env, chatId, ym);
    const champ = await lastMonthChampion(env, chatId, ym);
    return send(env, chatId, `<b>${MONTHS[+ym.slice(5) - 1]} leaderboard</b>\n${boardText(board, chatId)}${champ ? `\n\nLast month's champion: <b>${esc(champ)}</b>` : ""}`, { reply_markup: keyboard([back]) });
  }
  if (data === "frm_") {
    const rows = [];
    for (const id of friends) rows.push([[`Remove ${(await env.GYM.get(`${id}:name`)) || "friend"}`.slice(0, 40), `fx_${id}`]]);
    rows.push(back);
    return send(env, chatId, "Who should I remove? You'll both stop seeing each other.", { reply_markup: keyboard(rows) });
  }

  // everything below needs an existing friendship
  const parts = data.split("_");
  const otherId = parseInt(parts[1], 10);
  if (!friends.includes(otherId)) return send(env, chatId, "You're not friends with them.", { reply_markup: keyboard([back]) });

  if (data.startsWith("fx_")) {
    for (const [a, b] of [[chatId, otherId], [otherId, chatId]]) {
      const list = (await getJSON(env, `${a}:friends`, [])).filter((x) => x !== b);
      await env.GYM.put(`${a}:friends`, JSON.stringify(list));
    }
    return send(env, chatId, "Removed.", { reply_markup: keyboard([back]) });
  }
  if (data.startsWith("fr_")) return sendCalendar(env, otherId, today().slice(0, 7), chatId);
  if (data.startsWith("fcal_")) return sendCalendar(env, otherId, parts[2], chatId);
  if (data.startsWith("fp_")) {
    const prs = await getJSON(env, `${otherId}:prs`, {});
    const name = (await env.GYM.get(`${otherId}:name`)) || "Friend";
    const names = Object.keys(prs).sort();
    const text = names.length
      ? `<b>${esc(name)}'s personal records</b>\n` + names.map((n) => `${esc(n)}: ${prs[n].kg} kg x ${prs[n].reps} (${prettyDate(prs[n].date)})`).join("\n")
      : `${esc(name)} hasn't logged any lifts yet.`;
    return send(env, chatId, text, { reply_markup: keyboard([[[`${name}'s calendar`.slice(0, 40), `fr_${otherId}`], ["Friends", "g_friends"]]]) });
  }
  return send(env, chatId, "Unknown action.", { reply_markup: keyboard([back]) });
}

async function screenshot(env, html, width = 1536, height = 1024) {
  for (const path of ["browser-run", "browser-rendering", "browser-run"]) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/${path}/screenshot`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          html,
          viewport: { width, height, deviceScaleFactor: 1 },
          gotoOptions: { waitUntil: "networkidle0", timeout: 20000 },
        }),
      });
      const type = res.headers.get("content-type") || "";
      if (res.ok && type.startsWith("image/")) return new Uint8Array(await res.arrayBuffer());
      console.log("screenshot failed", path, res.status, (await res.text()).slice(0, 300));
      if (res.status === 429) await new Promise((r) => setTimeout(r, 10000)); // free plan: wait and retry
    } catch (e) {
      console.log("screenshot error", path, e && e.message);
    }
  }
  return null;
}

async function telegramImageDataUrl(env, fileId) {
  try {
    const info = await tg(env, "getFile", { file_id: fileId });
    if (!info.ok) return null;
    const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

// Which body regions light up for each muscle group.
const REGIONS = {
  chest: ["chest"], back: ["lats", "lowback"], legs: ["quads", "hams", "calves", "glutes"], shoulders: ["delts"],
  biceps: ["biceps"], triceps: ["triceps"], arms: ["biceps", "triceps", "forearms"], traps: ["traps"],
  abs: ["abs"], core: ["abs"], glutes: ["glutes"], calves: ["calves"], forearms: ["forearms"],
  quads: ["quads"], hamstrings: ["hams"],
};

function bodySVG(active, accent, side) {
  const c = (r) => (active.has(r) ? accent : "#24242c");
  const st = `stroke="#0b0b10" stroke-width="1.2"`;
  const head = `<circle cx="50" cy="13" r="8.5" fill="#1b1b22" ${st}/><rect x="45.5" y="20" width="9" height="6" fill="#1b1b22"/>`;
  if (side === "front") {
    return `<svg viewBox="0 0 100 200" class="body">${head}
      <path d="M38 26 L50 30 L62 26 L58 32 L42 32 Z" fill="${c("traps")}" ${st}/>
      <ellipse cx="30" cy="38" rx="9" ry="8" fill="${c("delts")}" ${st}/><ellipse cx="70" cy="38" rx="9" ry="8" fill="${c("delts")}" ${st}/>
      <path d="M38 32 Q50 30 50 34 L50 52 Q42 54 37 50 Q35 40 38 32Z" fill="${c("chest")}" ${st}/>
      <path d="M62 32 Q50 30 50 34 L50 52 Q58 54 63 50 Q65 40 62 32Z" fill="${c("chest")}" ${st}/>
      <rect x="41" y="54" width="18" height="34" rx="5" fill="${c("abs")}" ${st}/>
      <path d="M41 63 H59 M41 72 H59 M41 80 H59 M50 54 V88" stroke="#0b0b10" stroke-width="1.2"/>
      <ellipse cx="24" cy="56" rx="5.5" ry="12" fill="${c("biceps")}" ${st}/><ellipse cx="76" cy="56" rx="5.5" ry="12" fill="${c("biceps")}" ${st}/>
      <ellipse cx="20" cy="82" rx="4.5" ry="12" fill="${c("forearms")}" ${st}/><ellipse cx="80" cy="82" rx="4.5" ry="12" fill="${c("forearms")}" ${st}/>
      <path d="M40 90 L60 90 L58 98 L42 98 Z" fill="#1b1b22" ${st}/>
      <path d="M40 98 Q36 120 40 145 L49 145 L49 100 Z" fill="${c("quads")}" ${st}/><path d="M60 98 Q64 120 60 145 L51 145 L51 100 Z" fill="${c("quads")}" ${st}/>
      <ellipse cx="43" cy="168" rx="5.5" ry="16" fill="${c("calves")}" ${st}/><ellipse cx="57" cy="168" rx="5.5" ry="16" fill="${c("calves")}" ${st}/>
    </svg>`;
  }
  return `<svg viewBox="0 0 100 200" class="body">${head}
    <path d="M36 28 L50 24 L64 28 L58 44 L50 50 L42 44 Z" fill="${c("traps")}" ${st}/>
    <ellipse cx="30" cy="38" rx="9" ry="8" fill="${c("delts")}" ${st}/><ellipse cx="70" cy="38" rx="9" ry="8" fill="${c("delts")}" ${st}/>
    <path d="M36 44 L42 46 L49 52 L49 78 Q40 76 37 66 Q34 54 36 44Z" fill="${c("lats")}" ${st}/>
    <path d="M64 44 L58 46 L51 52 L51 78 Q60 76 63 66 Q66 54 64 44Z" fill="${c("lats")}" ${st}/>
    <rect x="42" y="79" width="16" height="11" rx="3" fill="${c("lowback")}" ${st}/>
    <ellipse cx="24" cy="56" rx="5.5" ry="12" fill="${c("triceps")}" ${st}/><ellipse cx="76" cy="56" rx="5.5" ry="12" fill="${c("triceps")}" ${st}/>
    <ellipse cx="20" cy="82" rx="4.5" ry="12" fill="${c("forearms")}" ${st}/><ellipse cx="80" cy="82" rx="4.5" ry="12" fill="${c("forearms")}" ${st}/>
    <ellipse cx="44" cy="100" rx="8" ry="9" fill="${c("glutes")}" ${st}/><ellipse cx="56" cy="100" rx="8" ry="9" fill="${c("glutes")}" ${st}/>
    <path d="M37 108 Q36 128 40 145 L49 145 L49 110 Z" fill="${c("hams")}" ${st}/><path d="M63 108 Q64 128 60 145 L51 145 L51 110 Z" fill="${c("hams")}" ${st}/>
    <ellipse cx="43" cy="168" rx="6" ry="16" fill="${c("calves")}" ${st}/><ellipse cx="57" cy="168" rx="6" ry="16" fill="${c("calves")}" ${st}/>
  </svg>`;
}

function calParts({ year, month, monthDays, settings: s, sessions, todayNum, places = [] }) {
  const a = s.accent;
  const first = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const rows = Math.ceil((first + daysInMonth) / 7);

  const isNow = todayNum > 0;
  const expected = isNow ? Math.max(1, Math.round((s.goal * todayNum) / daysInMonth)) : s.goal;
  const consistency = Math.min(100, Math.round((sessions / expected) * 100));

  const trained = new Set();
  Object.values(monthDays).forEach((d) => d.type === "gym" && (d.muscles || []).forEach((m) => trained.add(m)));
  const regions = new Set();
  trained.forEach((m) => (REGIONS[m.toLowerCase()] || []).forEach((r) => regions.add(r)));

  const check = `<svg viewBox="0 0 24 24" class="chk"><circle cx="12" cy="12" r="11" fill="${a}"/><path d="M6.5 12.5l3.5 3.5 7.5-8" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  let cells = "";
  for (let i = 0; i < rows * 7; i++) {
    const d = i - first + 1;
    if (d < 1 || d > daysInMonth) { cells += `<div class="cell empty"></div>`; continue; }
    const info = monthDays[d];
    let inner = `<div class="num">${d}</div>`;
    if (info?.type === "gym") {
      const ms = (info.muscles || []).slice(0, 3);
      const rest = ms.slice(1).map(esc).join(" · ");
      inner += `<div class="mark">${check}${ms.length ? `<div class="mus"><b>${esc(ms[0])}</b>${rest ? `<span>${rest}</span>` : ""}</div>` : `<div class="mus"><span>Workout</span></div>`}</div>`;
    } else if (info?.type === "rest") {
      inner += `<div class="mark rest">REST</div>`;
    }
    cells += `<div class="cell${d === todayNum ? " today" : ""}${info?.type === "gym" ? " done" : ""}">${inner}</div>`;
  }

  const goals = s.goals.map((g) => `<div class="goal${g.done ? " ok" : ""}"><span class="box">${g.done ? `<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/></svg>` : ""}</span>${esc(g.text)}</div>`).join("");
  const legend = (s.muscles.length ? s.muscles : ["Chest"]).slice(0, 8).map((m) => `<div class="lg"><i style="background:${trained.has(m) ? a : "#3a3a44"}"></i>${esc(m)}</div>`).join("");
  const note = s.notes?.[`${year}-${String(month).padStart(2, "0")}`] || "";
  const placeList = places.slice(0, note ? 2 : 4).map((p) => `<div class="pl"><i></i><span>${esc(p.name)}</span><em>${p.count ? `${p.count}x` : ""}</em></div>`).join("");
  const motto = esc(s.motto).split("\n").map((l) => `<div>${l}</div>`).join("");

  return { a, rows, consistency, regions, cells, goals, legend, note, placeList, motto };
}

function calendarHTML(args) {
  const { year, month, settings: s, sessions, total, streak, art, minutesMonth = 0, champion = "" } = args;
  const { a, rows, consistency, regions, cells, goals, legend, note, placeList, motto } = calParts(args);
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@500;600;700&family=Russo+One&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:1536px;height:1024px;overflow:hidden;background:#060608;color:#e8e8ee;font-family:'Rajdhani','Inter',sans-serif;position:relative}
.bg{position:absolute;inset:0;background:
 radial-gradient(900px 500px at 15% 0%, ${a}1f, transparent 60%),
 radial-gradient(700px 500px at 100% 100%, ${a}14, transparent 60%),
 repeating-linear-gradient(120deg, transparent 0 140px, rgba(255,255,255,.025) 140px 150px, transparent 150px 330px),
 linear-gradient(160deg,#0d0d12,#050507)}
.slash{position:absolute;height:6px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.35),transparent);transform:rotate(-38deg);filter:blur(.5px)}
.art{position:absolute;left:10px;top:0;width:500px;height:362px;background-size:cover;background-position:center top;
 -webkit-mask-image:radial-gradient(ellipse 50% 62% at 50% 36%, #000 45%, transparent 100%);mask-image:radial-gradient(ellipse 50% 62% at 50% 36%, #000 45%, transparent 100%);filter:grayscale(1) brightness(.92)}
.head{position:absolute;left:0;right:0;top:54px;text-align:center}
.crown{width:74px;height:46px;margin:0 auto 4px;display:block}
.title{font-family:'Russo One','Inter',sans-serif;font-style:italic;font-size:112px;line-height:1;letter-spacing:4px;
 background:linear-gradient(180deg,#ffffff 0%,#c9c9d4 45%,#7d7d8c 100%);-webkit-background-clip:text;color:transparent}
.tag{margin-top:18px;font-size:19px;letter-spacing:9px;color:#b9b9c6;font-weight:600;font-style:italic;white-space:pre}
.month{position:absolute;right:30px;top:122px;width:358px;height:72px;border:1.5px solid rgba(255,255,255,.18);
 transform:skewX(-18deg);background:linear-gradient(90deg,rgba(255,255,255,.04),rgba(255,255,255,.01));display:flex;align-items:center;justify-content:center}
.month span{transform:skewX(18deg);font-family:'Russo One','Inter',sans-serif;font-style:italic;font-size:30px;letter-spacing:2px;color:#d6d6e0}
.month b{color:${a};font-weight:400;margin-left:12px}
.champ{position:absolute;right:44px;top:212px;width:330px;text-align:center;font-size:16px;letter-spacing:2px;color:#9a9aa8;font-weight:600}
.champ b{color:${a}}
.panel{position:absolute;border:1.5px solid rgba(255,255,255,.14);border-radius:14px;background:rgba(10,10,14,.82)}
.ph{display:flex;align-items:center;gap:14px;padding:16px 24px;border-bottom:1px solid rgba(255,255,255,.1);
 font-family:'Russo One','Inter',sans-serif;font-style:italic;font-size:22px;letter-spacing:1px;color:#e6e6ee}
.ph svg{width:30px;height:30px}
.stats{left:28px;top:370px;width:312px;height:318px}
.stat{display:flex;align-items:center;gap:22px;padding:14px 26px 6px}
.stat svg{width:62px;height:46px;flex:none}
.stat .l{font-size:17px;letter-spacing:1.5px;color:#a9a9b6;font-weight:600;line-height:1.15}
.stat .v{font-family:'Russo One','Inter',sans-serif;font-size:31px;color:${a};letter-spacing:1px;margin-top:2px}
.goals{left:28px;top:708px;width:318px;height:202px;overflow:hidden}
.goal{display:flex;align-items:center;gap:16px;padding:6px 26px;font-size:18px;font-weight:600;color:#c9c9d4}
.goal.ok{color:#fff}
.box{width:20px;height:20px;border:1.5px solid rgba(255,255,255,.35);border-radius:3px;flex:none;display:flex}
.goal.ok .box{background:${a};border-color:${a}}
.cal{position:absolute;left:370px;top:297px;width:832px;height:625px;border:1.5px solid rgba(255,255,255,.14);border-radius:12px;overflow:hidden;background:rgba(6,6,9,.85)}
.wd{display:grid;grid-template-columns:repeat(7,1fr);height:50px;border-bottom:1px solid rgba(255,255,255,.12)}
.wd div{display:flex;align-items:center;justify-content:center;font-family:'Russo One','Inter',sans-serif;font-style:italic;font-size:20px;color:#d8d8e2;border-right:1px solid rgba(255,255,255,.08)}
.grid{display:grid;grid-template-columns:repeat(7,1fr);grid-template-rows:repeat(${rows},1fr);height:575px}
.cell{border-right:1px solid rgba(255,255,255,.08);border-bottom:1px solid rgba(255,255,255,.08);position:relative;padding:8px 10px}
.cell.done{background:linear-gradient(180deg,${a}10,transparent)}
.cell.today{box-shadow:inset 0 0 0 2px ${a}}
.num{font-size:22px;font-weight:600;color:#e4e4ec}
.mark{position:absolute;left:0;right:0;top:${rows > 5 ? 26 : 34}px;display:flex;flex-direction:column;align-items:center}
.chk{width:${rows > 5 ? 26 : 30}px;height:${rows > 5 ? 26 : 30}px}
.mus{text-align:center;line-height:1.05;margin-top:3px;max-width:100%;padding:0 4px}
.mus b,.mus span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mus b{display:block;font-size:${rows > 5 ? 16 : 18}px;font-weight:700;color:#f2f2f6}
.mus span{display:block;font-size:${rows > 5 ? 13 : 15}px;font-weight:500;color:#a8a8b4}
.mark.rest{top:44px;font-size:15px;letter-spacing:3px;color:#7d7d8a;font-weight:700}
.split{left:1228px;top:294px;width:280px;height:406px}
.bodies{display:flex;justify-content:center;gap:6px;padding:14px 10px 4px}
.body{width:118px;height:236px}
.legend{display:grid;grid-template-columns:1fr 1fr;gap:4px 10px;padding:6px 26px}
.lg{display:flex;align-items:center;gap:10px;font-size:17px;font-weight:600;color:#cfcfd8}
.lg i{width:13px;height:13px;border-radius:50%;display:block}
.notes{left:1228px;top:718px;width:280px;height:202px;overflow:hidden}
.notes p{padding:14px 24px;font-size:17px;font-weight:500;color:#cfcfd8;line-height:1.3;white-space:pre-wrap}
.notes p.small{padding:4px 24px;font-size:15px;color:#9a9aa8;border-top:1px solid rgba(255,255,255,.08);margin:4px 16px 0;padding:8px 8px}
.pls{padding:10px 22px 0}
.pl{display:flex;align-items:center;gap:10px;font-size:17px;font-weight:600;color:#dcdce4;padding:3px 0}
.pl i{width:8px;height:8px;border-radius:50%;background:${a};flex:none}
.pl span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl em{font-style:normal;color:${a};font-size:16px}
.motto{position:absolute;left:34px;top:944px;border-left:4px solid ${a};padding-left:30px;font-size:21px;letter-spacing:8px;color:#b8b8c6;font-weight:600;font-style:italic;line-height:1.5}
.bar{position:absolute;left:400px;right:400px;top:956px;display:flex;align-items:center;gap:20px}
.bar i{flex:1;height:2px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.35),transparent)}
.bar svg{width:210px;height:70px}
.sig{position:absolute;right:62px;top:952px;font-family:'Russo One','Inter',sans-serif;font-style:italic;font-size:26px;letter-spacing:3px;color:#8b8b98}
</style></head><body>
<div class="bg"></div>
<div class="slash" style="width:420px;left:1150px;top:90px"></div>
<div class="slash" style="width:300px;left:1240px;top:240px;opacity:.6"></div>
<div class="slash" style="width:360px;left:-60px;top:160px;opacity:.5"></div>
<div class="slash" style="width:300px;left:1290px;top:900px;opacity:.5"></div>
${art ? `<div class="art" style="background-image:url('${art}')"></div>` : ""}
<div class="head">
 <svg class="crown" viewBox="0 0 74 46"><path d="M4 40 L10 12 L24 26 L37 4 L50 26 L64 12 L70 40 Z" fill="none" stroke="#bdbdc9" stroke-width="4" stroke-linejoin="round"/><rect x="6" y="40" width="62" height="5" fill="#bdbdc9"/></svg>
 <div class="title">${esc(s.title)}</div>
 <div class="tag">${esc(s.tagline)}</div>
</div>
<div class="month"><span>${MONTHS[month - 1].toUpperCase()}<b>${year}</b></span></div>
${champion ? `<div class="champ">LAST MONTH'S CHAMPION: <b>${esc(champion)}</b></div>` : ""}

<div class="panel stats">
 <div class="ph"><svg viewBox="0 0 30 30"><rect x="3" y="17" width="6" height="10" fill="${a}"/><rect x="12" y="11" width="6" height="16" fill="${a}"/><rect x="21" y="4" width="6" height="23" fill="${a}"/></svg>YOUR STATS</div>
 <div class="stat"><svg viewBox="0 0 62 46"><rect x="4" y="13" width="7" height="20" rx="2" fill="#9a9aa8"/><rect x="12" y="8" width="8" height="30" rx="2" fill="#c4c4ce"/><rect x="20" y="20" width="22" height="6" fill="#c4c4ce"/><rect x="42" y="8" width="8" height="30" rx="2" fill="#c4c4ce"/><rect x="51" y="13" width="7" height="20" rx="2" fill="#9a9aa8"/></svg>
  <div><div class="l">WORKOUTS<br>THIS MONTH</div><div class="v">${sessions} / ${s.goal}</div></div></div>
 <div class="stat"><svg viewBox="0 0 62 46"><path d="M31 4 C35 14 44 18 44 29 A13 13 0 0 1 18 29 C18 22 23 19 24 13 C27 18 29 19 30 22 C32 16 31 10 31 4Z" fill="#8f8f9c"/></svg>
  <div><div class="l">CONSISTENCY</div><div class="v">${consistency}%${minutesMonth ? `<span style="font-size:18px;color:#9a9aa8;margin-left:10px;font-family:Rajdhani,Inter">${Math.floor(minutesMonth / 60)}h ${minutesMonth % 60}m in gym</span>` : ""}</div></div></div>
 <div class="stat"><svg viewBox="0 0 62 46"><path d="M19 5 H43 V16 A12 12 0 0 1 19 16 Z" fill="#a4a4b0"/><path d="M19 8 H11 Q11 20 21 21 M43 8 H51 Q51 20 41 21" stroke="#a4a4b0" stroke-width="3" fill="none"/><rect x="28" y="28" width="6" height="8" fill="#a4a4b0"/><rect x="21" y="36" width="20" height="5" rx="1" fill="#a4a4b0"/></svg>
  <div><div class="l">ALL TIME</div><div class="v">${total}<span style="font-size:18px;color:#9a9aa8;margin-left:10px;font-family:Rajdhani,Inter">streak ${streak} wk</span></div></div></div>
</div>

<div class="panel goals">
 <div class="ph"><svg viewBox="0 0 30 30"><circle cx="15" cy="15" r="12" fill="none" stroke="${a}" stroke-width="2.5"/><circle cx="15" cy="15" r="7" fill="none" stroke="${a}" stroke-width="2.5"/><circle cx="15" cy="15" r="2.5" fill="${a}"/><path d="M15 15 L27 3" stroke="#ddd" stroke-width="2"/></svg>GOALS</div>
 <div style="padding-top:8px">${goals}</div>
</div>

<div class="cal">
 <div class="wd">${["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].map((d) => `<div>${d}</div>`).join("")}</div>
 <div class="grid">${cells}</div>
</div>

<div class="panel split">
 <div class="ph">MUSCLE SPLIT</div>
 <div class="bodies">${bodySVG(regions, a, "front")}${bodySVG(regions, a, "back")}</div>
 <div class="legend">${legend}</div>
</div>

<div class="panel notes">
 <div class="ph"><svg viewBox="0 0 30 30"><path d="M15 3 C9 3 5 7.5 5 13 C5 20 15 28 15 28 C15 28 25 20 25 13 C25 7.5 21 3 15 3Z" fill="${a}"/><circle cx="15" cy="13" r="4" fill="#0a0a0e"/></svg>${placeList ? "PLACES" : "NOTES"}</div>
 ${placeList ? `<div class="pls">${placeList}</div>` : ""}
 ${note ? `<p class="${placeList ? "small" : ""}">${esc(note)}</p>` : ""}
</div>

<div class="motto">${motto}</div>
<div class="bar"><i></i><svg viewBox="0 0 210 70"><rect x="10" y="22" width="12" height="26" rx="3" fill="#8a8a96"/><rect x="24" y="10" width="16" height="50" rx="3" fill="#bcbcc8"/><rect x="40" y="31" width="130" height="8" fill="#9c9ca8"/><rect x="170" y="10" width="16" height="50" rx="3" fill="#bcbcc8"/><rect x="188" y="22" width="12" height="26" rx="3" fill="#8a8a96"/></svg><i></i></div>
<div class="sig">PERFECTO</div>
</body></html>`;
}

// ---------- coaching: what to train, milestones, nudges ----------

const PAIRS = { chest: "Triceps", triceps: "Chest", back: "Biceps", biceps: "Back", shoulders: "Traps", traps: "Shoulders" };
const MILESTONES = [100, 150, 200, 250, 300, 365, 400, 500, 600, 700, 800, 900, 1000];

function daysBetween(a, b) {
  return Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
}

function lastTrainedMap(days, muscles) {
  const last = {};
  for (const d of Object.keys(days).sort()) {
    const info = dayInfo(days[d]);
    if (info.type === "gym") for (const m of info.muscles || []) last[m] = d;
  }
  const t = today();
  return muscles.map((m) => ({ m, last: last[m] || null, ago: last[m] ? daysBetween(last[m], t) : Infinity }));
}

async function whatToTrain(env, chatId) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const s = await getSettings(env, chatId);
  const t = today();
  const todayInfo = dayInfo(days[t]);
  const list = lastTrainedMap(days, s.muscles).sort((x, y) => y.ago - x.ago);
  if (!list.length) return "Add muscle groups in Settings first.";

  const agoText = (x) => (x.ago === Infinity ? "not logged yet" : x.ago === 0 ? "today" : x.ago === 1 ? "yesterday" : `${x.ago} days ago`);
  let lines = [];
  if (todayInfo?.type === "gym") {
    lines.push(`You already trained today${todayInfo.muscles?.length ? ` (${esc(todayInfo.muscles.join(", "))})` : ""}. Recover well.`);
    lines.push("");
    lines.push("<b>Next session:</b>");
  } else {
    lines.push("<b>What to train today</b>");
  }
  const top = list[0];
  const partnerName = PAIRS[top.m.toLowerCase()];
  const partner = partnerName && list.find((x) => x.m.toLowerCase() === partnerName.toLowerCase());
  const pick = [top, partner].filter(Boolean);
  lines.push(`${esc(pick.map((x) => x.m).join(" + "))}`);
  lines.push(pick.map((x) => `Last ${esc(x.m.toLowerCase())}: ${agoText(x)}`).join("\n"));

  const neglected = list.filter((x) => x.ago >= 8 && x.ago !== Infinity && !pick.includes(x));
  if (neglected.length) {
    lines.push("");
    lines.push("<b>Falling behind:</b> " + neglected.map((x) => `${esc(x.m)} (${x.ago} days)`).join(", "));
  }
  return lines.join("\n");
}

// Runs after a gym day is logged: milestone badges and friend nudges.
async function afterGymDay(env, chatId) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const st = stats(days);
  const before = parseInt((await env.GYM.get(`${chatId}:prev`)) || "0", 10);
  const total = st.gymDays.length + before;

  const reached = await getJSON(env, `${chatId}:milestones`, []);
  const crossed = MILESTONES.filter((m) => total >= m && !reached.includes(m));
  if (crossed.length) {
    await env.GYM.put(`${chatId}:milestones`, JSON.stringify([...reached, ...crossed]));
    await sendMilestone(env, chatId, crossed[crossed.length - 1]);
  }

  const hour = new Date(Date.now() + 5 * 3600 * 1000).getUTCHours();
  if (hour < 7 || hour >= 22) return;
  const myName = (await env.GYM.get(`${chatId}:name`)) || "Your friend";
  for (const f of await getJSON(env, `${chatId}:friends`, [])) {
    const fs = await getSettings(env, f);
    if (fs.nudges === false) continue;
    if ((await env.GYM.get(`${f}:nudged`)) === today()) continue;
    const fdays = await getJSON(env, `${f}:days`, {});
    if (dayInfo(fdays[today()])?.type === "gym") continue;
    await env.GYM.put(`${f}:nudged`, today());
    await send(env, f, `${esc(myName)} already trained today. You?`, { reply_markup: keyboard([[["Trained today", "g_today"], ["What to train", "g_what"]]]) });
  }
}

async function sendMilestone(env, chatId, n) {
  const s = await getSettings(env, chatId);
  const name = (await env.GYM.get(`${chatId}:name`)) || "";
  const caption = `<b>${n} workouts!</b> That's a milestone. Keep going.`;
  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    const art = s.art === "default" ? DEFAULT_ART : s.art ? await telegramImageDataUrl(env, s.art) : null;
    const ok = await sendPicture(env, chatId, badgeHTML({ n, name, s, art }), 1080, 1080, caption, null);
    if (ok) return;
  }
  return send(env, chatId, caption);
}

// ---------- weekly report and morning message (from the cron triggers) ----------

async function morning(env, chatId) {
  const s = await getSettings(env, chatId);
  const t = today();
  if (t.endsWith("-01")) {
    const prevYm = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
    const board = await monthBoard(env, chatId, prevYm);
    if (board.length > 1 && board[0].sessions > 0) {
      await send(env, chatId, `<b>${MONTHS[+prevYm.slice(5) - 1]} champion: ${esc(board[0].name)}</b> with ${plural(board[0].sessions, "workout")}.\n\n` + boardText(board, chatId));
    }
  }
  if (s.morning === false || !isGymDay(s)) return;
  return send(env, chatId, await whatToTrain(env, chatId), { reply_markup: keyboard([[["Trained today", "g_today"], ["Menu", "g_menu"]]]) });
}

async function weeklyReport(env, chatId) {
  const s = await getSettings(env, chatId);
  if (s.weekly === false) return;
  const days = await getJSON(env, `${chatId}:days`, {});
  const t = today();
  const from = new Date(Date.parse(t) - 6 * 86400000).toISOString().slice(0, 10);
  const prevFrom = new Date(Date.parse(t) - 13 * 86400000).toISOString().slice(0, 10);
  const inRange = (a, b) => Object.keys(days).filter((d) => d >= a && d < b && dayInfo(days[d]).type === "gym");
  const week = inRange(from, "9999");
  const prevWeek = inRange(prevFrom, from);
  const minutes = week.reduce((n, d) => n + (dayInfo(days[d]).minutes || 0), 0);
  const counts = {};
  week.forEach((d) => (dayInfo(days[d]).muscles || []).forEach((m) => (counts[m] = (counts[m] || 0) + 1)));
  const most = Object.entries(counts).sort((x, y) => y[1] - x[1])[0];
  const missed = s.muscles.filter((m) => !counts[m]);

  // PRs set this week
  const lifts = await getJSON(env, `${chatId}:lifts`, []);
  const best = (await env.GYM.get(`${chatId}:seeded`)) ? JSON.parse(JSON.stringify(HISTORY.prs)) : {};
  const newPrs = [];
  for (const l of lifts) {
    const p = best[l.name];
    const isPr = !p || l.kg > p.kg || (l.kg === p.kg && l.reps > p.reps);
    if (isPr) { best[l.name] = l; if (l.date >= from) newPrs.push(l); }
  }

  const diff = week.length - prevWeek.length;
  const lines = [
    `<b>Weekly report</b> (${prettyDate(from)} to ${prettyDate(t)})`,
    `Sessions: <b>${week.length}</b> (last week ${prevWeek.length}${diff ? `, ${diff > 0 ? "+" : ""}${diff}` : ""})`,
  ];
  if (minutes) lines.push(`Time in the gym: ${fmtMinutes(minutes)}`);
  if (most) lines.push(`Most trained: ${esc(most[0])} (${most[1]}x)`);
  if (newPrs.length) lines.push(`New PRs: ${newPrs.map((l) => `${esc(l.name)} ${l.kg} kg x ${l.reps}`).join(", ")}`);
  if (week.length && missed.length) lines.push(`Not trained this week: ${esc(missed.join(", "))}`);
  const friends = await getJSON(env, `${chatId}:friends`, []);
  if (friends.length) {
    const board = [];
    for (const id of [chatId, ...friends]) {
      const d = await getJSON(env, `${id}:days`, {});
      board.push({ id, name: id === chatId ? "You" : (await env.GYM.get(`${id}:name`)) || "Friend", n: Object.keys(d).filter((x) => x >= from && dayInfo(d[x]).type === "gym").length });
    }
    board.sort((x, y) => y.n - x.n);
    lines.push("", "<b>Friends this week</b>", ...board.map((b, i) => `${i + 1}. ${esc(b.name)}: ${b.n}`));
  }
  lines.push("", "Time for your weekly weigh-in?");
  return send(env, chatId, lines.join("\n"), { reply_markup: keyboard([[["Log weight", "pg_w"], ["This month", "g_month"]]]) });
}

// ---------- leaderboard ----------

async function monthBoard(env, chatId, ym) {
  const ids = [chatId, ...(await getJSON(env, `${chatId}:friends`, []))];
  const board = [];
  for (const id of ids) {
    const d = await getJSON(env, `${id}:days`, {});
    const list = Object.keys(d).filter((x) => x.startsWith(ym) && dayInfo(d[x]).type === "gym");
    board.push({
      id,
      name: (await env.GYM.get(`${id}:name`)) || "Friend",
      sessions: list.length,
      minutes: list.reduce((n, x) => n + (dayInfo(d[x]).minutes || 0), 0),
    });
  }
  return board.sort((x, y) => y.sessions - x.sessions || y.minutes - x.minutes);
}

function boardText(board, chatId) {
  return board.map((b, i) => `${i + 1}. ${esc(b.id === chatId ? `${b.name} (you)` : b.name)}: ${plural(b.sessions, "workout")}${b.minutes ? `, ${fmtMinutes(b.minutes)}` : ""}`).join("\n");
}

async function lastMonthChampion(env, chatId, ym) {
  if (!(await getJSON(env, `${chatId}:friends`, [])).length) return "";
  const prevYm = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
  const board = await monthBoard(env, chatId, prevYm);
  return board[0]?.sessions ? board[0].name : "";
}

// ---------- progress: lifts, weight, photos ----------

const PROGRESS_MENU = [
  [["Lift chart", "pg_lift"], ["Weight chart", "pg_wchart"]],
  [["Log weight", "pg_w"], ["Progress photo", "pg_photo"]],
  [["Compare photos", "pg_cmp"]],
  [["Back", "g_menu"]],
];

async function progressAction(env, chatId, data) {
  const s = await getSettings(env, chatId);
  if (data === "g_prog") return send(env, chatId, "<b>Progress</b>", { reply_markup: keyboard(PROGRESS_MENU) });

  if (data === "pg_w") {
    await env.GYM.put(`${chatId}:awaiting`, "weight");
    return send(env, chatId, "Send your body weight in kg, for example <code>72.5</code>. Or send /cancel.");
  }
  if (data === "pg_photo") {
    await env.GYM.put(`${chatId}:awaiting`, "photo");
    return send(env, chatId, "Send a progress photo. Same spot, same light each time works best. Or send /cancel.");
  }
  if (data === "pg_cmp") {
    const photos = await getJSON(env, `${chatId}:photos`, []);
    if (photos.length < 2) return send(env, chatId, "You need at least 2 progress photos to compare.", { reply_markup: keyboard(PROGRESS_MENU) });
    const first = photos[0], last = photos[photos.length - 1];
    await tg(env, "sendMediaGroup", {
      chat_id: chatId,
      media: [
        { type: "photo", media: first.file_id, caption: `Then: ${prettyDate(first.date)} ${first.date.slice(0, 4)}` },
        { type: "photo", media: last.file_id, caption: `Now: ${prettyDate(last.date)} ${last.date.slice(0, 4)}` },
      ],
    });
    return send(env, chatId, `${daysBetween(first.date, last.date)} days apart.`, { reply_markup: keyboard(PROGRESS_MENU) });
  }
  if (data === "pg_wchart") {
    const w = await getJSON(env, `${chatId}:weights`, {});
    const dates = Object.keys(w).sort();
    if (dates.length < 2) return send(env, chatId, "Log your weight at least twice to see a chart. Tap Log weight.", { reply_markup: keyboard(PROGRESS_MENU) });
    const pts = dates.map((d) => ({ label: prettyDate(d), value: w[d], note: `${w[d]}` }));
    const change = Math.round((w[dates[dates.length - 1]] - w[dates[0]]) * 10) / 10;
    const caption = `<b>Body weight</b>: ${w[dates[0]]} kg to ${w[dates[dates.length - 1]]} kg (${change > 0 ? "+" : ""}${change} kg)`;
    return chartOrText(env, chatId, { title: "BODY WEIGHT", unit: "kg", points: pts, s }, caption);
  }
  if (data === "pg_lift") {
    const names = await liftNames(env, chatId);
    if (!names.length) return send(env, chatId, "No lifts logged yet. Send something like <code>bench 80 5</code>.", { reply_markup: keyboard(PROGRESS_MENU) });
    const rows = [];
    for (let i = 0; i < names.length; i += 2) rows.push(names.slice(i, i + 2).map((n, j) => [n, `lc_${i + j}`]));
    rows.push([["Back", "g_prog"]]);
    return send(env, chatId, "Which lift?", { reply_markup: keyboard(rows) });
  }
  if (data.startsWith("lc_")) {
    const names = await liftNames(env, chatId);
    const name = names[parseInt(data.slice(3), 10)];
    if (!name) return progressAction(env, chatId, "pg_lift");
    const lifts = (await getJSON(env, `${chatId}:lifts`, [])).filter((l) => l.name === name);
    const byDate = {};
    for (const l of lifts) {
      const b = byDate[l.date];
      if (!b || l.kg > b.kg || (l.kg === b.kg && l.reps > b.reps)) byDate[l.date] = l;
    }
    const pts = Object.keys(byDate).sort().map((d) => ({ label: prettyDate(d), value: byDate[d].kg, note: `${byDate[d].kg}x${byDate[d].reps}` }));
    const hist = (await env.GYM.get(`${chatId}:seeded`)) && HISTORY.prs[name];
    if (hist) pts.unshift({ label: "Before", value: hist.kg, note: `${hist.kg}x${hist.reps}` });
    if (pts.length < 2) return send(env, chatId, `Only one ${esc(name)} entry so far (${pts[0].note}). Log it again next session to see the chart.`, { reply_markup: keyboard(PROGRESS_MENU) });
    const gain = Math.round((pts[pts.length - 1].value - pts[0].value) * 10) / 10;
    const fmt = (p) => p.note.replace("x", " kg x ");
    const caption = `<b>${esc(name)}</b>: ${fmt(pts[0])} to ${fmt(pts[pts.length - 1])} (${gain >= 0 ? "+" : ""}${gain} kg)`;
    return chartOrText(env, chatId, { title: `${name.toUpperCase()} PROGRESS`, unit: "kg", points: pts.slice(-20), s }, caption);
  }
  return send(env, chatId, "<b>Progress</b>", { reply_markup: keyboard(PROGRESS_MENU) });
}

async function liftNames(env, chatId) {
  const lifts = await getJSON(env, `${chatId}:lifts`, []);
  const prs = await getJSON(env, `${chatId}:prs`, {});
  return [...new Set([...Object.keys(prs), ...lifts.map((l) => l.name)])].sort().slice(0, 20);
}

async function chartOrText(env, chatId, chart, caption) {
  const kb = keyboard(PROGRESS_MENU);
  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    const ok = await sendPicture(env, chatId, chartHTML(chart), 1080, 1080, caption, kb);
    if (ok) return;
  }
  return send(env, chatId, caption + "\n" + chart.points.map((p) => `${p.label}: ${p.note}`).join("\n"), { reply_markup: kb });
}

// Draws HTML to a picture and sends it. Pictures are cached by content.
async function sendPicture(env, chatId, html, w, h, caption, kb) {
  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_photo" });
  const key = `img:${await sha256(html)}`;
  let png = await env.GYM.get(key, "arrayBuffer");
  png = png ? new Uint8Array(png) : await screenshot(env, html, w, h);
  if (!png) return false;
  await env.GYM.put(key, png, { expirationTtl: 60 * 60 * 24 * 30 });
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (kb) form.append("reply_markup", JSON.stringify(kb));
  form.append("photo", new Blob([png], { type: "image/png" }), "picture.png");
  const json = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json();
  return json.ok;
}

// ---------- picture templates: chart, badge, story ----------

const HEAD = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@500;600;700&family=Russo+One&display=swap" rel="stylesheet">`;

function baseCSS(a, w, h) {
  return `*{margin:0;padding:0;box-sizing:border-box}
body{width:${w}px;height:${h}px;overflow:hidden;background:#060608;color:#e8e8ee;font-family:'Rajdhani','Inter',sans-serif;position:relative}
.bg{position:absolute;inset:0;background:radial-gradient(800px 600px at 20% 0%, ${a}22, transparent 60%),radial-gradient(700px 600px at 100% 100%, ${a}18, transparent 60%),
 repeating-linear-gradient(120deg, transparent 0 140px, rgba(255,255,255,.025) 140px 150px, transparent 150px 330px),linear-gradient(160deg,#0d0d12,#050507)}
.ru{font-family:'Russo One','Inter',sans-serif;font-style:italic}
.silver{background:linear-gradient(180deg,#fff 0%,#c9c9d4 45%,#7d7d8c 100%);-webkit-background-clip:text;color:transparent}`;
}

function chartHTML({ title, unit, points, s }) {
  const a = s.accent;
  const W = 960, H = 560, padL = 70, padR = 40, padT = 40, padB = 70;
  const vals = points.map((p) => p.value);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const span = Math.max(hi - lo, 4);
  lo = Math.floor(lo - span * 0.15); hi = Math.ceil(hi + span * 0.15);
  const x = (i) => padL + (points.length === 1 ? 0 : (i * (W - padL - padR)) / (points.length - 1));
  const y = (v) => padT + ((hi - v) * (H - padT - padB)) / (hi - lo);
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`).join(" ");
  const area = `${line} L${x(points.length - 1)} ${H - padB} L${x(0)} ${H - padB} Z`;
  const ticks = 5;
  let grid = "";
  for (let i = 0; i <= ticks; i++) {
    const v = lo + ((hi - lo) * i) / ticks;
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" stroke="rgba(255,255,255,.08)"/><text x="${padL - 12}" y="${y(v) + 6}" text-anchor="end" fill="#8a8a96" font-size="18">${Math.round(v * 10) / 10}</text>`;
  }
  const step = Math.max(1, Math.ceil(points.length / 6));
  const maxI = vals.indexOf(Math.max(...vals));
  const dots = points.map((p, i) => {
    const show = i === 0 || i === points.length - 1 || i === maxI;
    const lbl = i % step === 0 || i === points.length - 1 ? `<text x="${x(i)}" y="${H - padB + 34}" text-anchor="middle" fill="#9a9aa8" font-size="18">${esc(p.label)}</text>` : "";
    return `<circle cx="${x(i)}" cy="${y(p.value)}" r="${show ? 9 : 6}" fill="${show ? a : "#0b0b10"}" stroke="${a}" stroke-width="3"/>${show ? `<text x="${x(i)}" y="${y(p.value) - 20}" text-anchor="middle" fill="#fff" font-size="22" font-weight="700">${esc(p.note)}</text>` : ""}${lbl}`;
  }).join("");
  const first = points[0].value, last = points[points.length - 1].value;
  const diff = Math.round((last - first) * 10) / 10;
  return `${HEAD}<style>${baseCSS(a, 1080, 1080)}
.t{position:absolute;left:60px;top:60px;font-size:64px}
.sub{position:absolute;left:64px;top:150px;font-size:24px;letter-spacing:6px;color:#9a9aa8;font-weight:600}
.box{position:absolute;left:60px;top:220px;width:960px;height:560px;border:1.5px solid rgba(255,255,255,.14);border-radius:16px;background:rgba(8,8,12,.8)}
.row{position:absolute;left:60px;right:60px;top:820px;display:flex;gap:24px}
.c{flex:1;border:1.5px solid rgba(255,255,255,.14);border-radius:14px;padding:22px 26px;background:rgba(8,8,12,.8)}
.c .l{font-size:20px;letter-spacing:3px;color:#9a9aa8;font-weight:600}.c .v{font-size:44px;color:${a};margin-top:6px}
.sig{position:absolute;right:64px;bottom:44px;font-size:24px;letter-spacing:3px;color:#7d7d8a}
</style></head><body><div class="bg"></div>
<div class="t ru silver">${esc(title)}</div><div class="sub">DISCIPLINE  •  CONSISTENCY  •  RESULTS</div>
<div class="box"><svg width="960" height="560" font-family="Rajdhani,Inter"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}" stop-opacity=".35"/><stop offset="1" stop-color="${a}" stop-opacity="0"/></linearGradient></defs>
${grid}<path d="${area}" fill="url(#g)"/><path d="${line}" fill="none" stroke="${a}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>${dots}</svg></div>
<div class="row"><div class="c"><div class="l">START</div><div class="v ru">${first} ${unit}</div></div><div class="c"><div class="l">NOW</div><div class="v ru">${last} ${unit}</div></div><div class="c"><div class="l">CHANGE</div><div class="v ru">${diff > 0 ? "+" : ""}${diff} ${unit}</div></div></div>
<div class="sig ru">PERFECTO</div></body></html>`;
}

function badgeHTML({ n, name, s, art }) {
  const a = s.accent;
  return `${HEAD}<style>${baseCSS(a, 1080, 1080)}
.art{position:absolute;left:0;top:0;width:1080px;height:760px;background-size:cover;background-position:center 20%;filter:grayscale(1) brightness(.7);
 -webkit-mask-image:linear-gradient(180deg,#000 30%,transparent 100%);mask-image:linear-gradient(180deg,#000 30%,transparent 100%)}
.wrap{position:absolute;left:0;right:0;top:330px;text-align:center}
.crown{width:120px;height:74px}
.n{font-size:300px;line-height:1;color:${a};text-shadow:0 0 60px ${a}88}
.w{font-size:72px;letter-spacing:10px;margin-top:6px}
.nm{margin-top:34px;font-size:34px;letter-spacing:8px;color:#b8b8c6;font-weight:600}
.m{position:absolute;left:0;right:0;bottom:70px;text-align:center;font-size:26px;letter-spacing:10px;color:#8b8b98;font-weight:600;font-style:italic}
.ring{position:absolute;left:140px;top:240px;width:800px;height:800px;border-radius:50%;border:2px solid ${a}44}
</style></head><body><div class="bg"></div>${art ? `<div class="art" style="background-image:url('${art}')"></div>` : ""}<div class="ring"></div>
<div class="wrap"><svg class="crown" viewBox="0 0 74 46"><path d="M4 40 L10 12 L24 26 L37 4 L50 26 L64 12 L70 40 Z" fill="none" stroke="#d6d6e0" stroke-width="4" stroke-linejoin="round"/><rect x="6" y="40" width="62" height="5" fill="#d6d6e0"/></svg>
<div class="n ru">${n}</div><div class="w ru silver">WORKOUTS</div><div class="nm">${esc((name || "").toUpperCase())}  •  ${prettyDate(today()).toUpperCase()} ${today().slice(0, 4)}</div></div>
<div class="m">${esc(s.motto).replace("\n", " ")}</div></body></html>`;
}

function storyHTML(args) {
  const { year, month, settings: s, sessions, total, streak, art, minutesMonth = 0, champion = "" } = args;
  const { a, rows, consistency, regions, cells, legend, placeList, motto } = calParts(args);
  const ch = rows > 5 ? 96 : 114;
  return `${HEAD}<style>${baseCSS(a, 1080, 1920)}
.art{position:absolute;left:0;top:0;width:1080px;height:820px;background-size:cover;background-position:center 15%;filter:grayscale(1) brightness(.85);
 -webkit-mask-image:linear-gradient(180deg,#000 45%,transparent 100%);mask-image:linear-gradient(180deg,#000 45%,transparent 100%)}
.head{position:absolute;left:0;right:0;top:${art ? 440 : 150}px;text-align:center}
.crown{width:80px;height:50px}
.title{font-size:124px;line-height:1;letter-spacing:4px}
.tag{margin-top:16px;font-size:22px;letter-spacing:9px;color:#b9b9c6;font-weight:600;font-style:italic;white-space:pre}
.month{margin:22px auto 0;display:inline-block;padding:10px 40px;border:1.5px solid rgba(255,255,255,.18);transform:skewX(-18deg)}
.month span{display:inline-block;transform:skewX(18deg);font-size:34px;letter-spacing:2px;color:#d6d6e0}.month b{color:${a};font-weight:400;margin-left:12px}
.champ{margin-top:12px;font-size:20px;letter-spacing:2px;color:#9a9aa8;font-weight:600}.champ b{color:${a}}
.main{position:absolute;left:40px;right:40px;top:${art ? 800 : 560}px;display:flex;flex-direction:column;gap:24px}
.cal{width:1000px;border:1.5px solid rgba(255,255,255,.14);border-radius:14px;overflow:hidden;background:rgba(6,6,9,.88)}
.wd{display:grid;grid-template-columns:repeat(7,1fr);height:56px;border-bottom:1px solid rgba(255,255,255,.12)}
.wd div{display:flex;align-items:center;justify-content:center;font-size:22px;color:#d8d8e2;border-right:1px solid rgba(255,255,255,.08)}
.grid{display:grid;grid-template-columns:repeat(7,1fr);grid-auto-rows:${ch}px}
.cell{border-right:1px solid rgba(255,255,255,.08);border-bottom:1px solid rgba(255,255,255,.08);position:relative;padding:8px 10px}
.cell.done{background:linear-gradient(180deg,${a}14,transparent)}.cell.today{box-shadow:inset 0 0 0 2px ${a}}
.num{font-size:24px;font-weight:600;color:#e4e4ec}
.mark{position:absolute;left:0;right:0;top:${rows > 5 ? 30 : 38}px;display:flex;flex-direction:column;align-items:center}
.chk{width:30px;height:30px}.mus{text-align:center;line-height:1.05;margin-top:3px;max-width:100%;padding:0 4px}
.mus b,.mus span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mus b{font-size:18px;font-weight:700;color:#f2f2f6}.mus span{font-size:15px;color:#a8a8b4}
.mark.rest{top:48px;font-size:16px;letter-spacing:3px;color:#7d7d8a;font-weight:700}
.stats{display:flex;gap:20px}
.st{flex:1;border:1.5px solid rgba(255,255,255,.14);border-radius:14px;padding:18px 22px;background:rgba(8,8,12,.85)}
.st .l{font-size:19px;letter-spacing:3px;color:#9a9aa8;font-weight:600}.st .v{font-size:44px;color:${a};margin-top:4px}
.st .x{font-size:18px;color:#8a8a96;font-weight:600}
.bottom{display:flex;gap:20px;align-items:stretch;height:200px}
.panel{border:1.5px solid rgba(255,255,255,.14);border-radius:14px;background:rgba(8,8,12,.85);padding:16px 20px}
.bodies{display:flex;gap:4px}.body{width:96px;height:192px}
.legend{display:grid;grid-template-columns:1fr 1fr;gap:4px 14px;align-content:center}
.lg{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:600;color:#cfcfd8}.lg i{width:12px;height:12px;border-radius:50%;display:block}
.pls .h{font-size:20px;letter-spacing:3px;color:#d6d6e0;margin-bottom:8px}
.pl{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:600;color:#dcdce4;padding:3px 0}
.pl i{width:9px;height:9px;border-radius:50%;background:${a};flex:none}.pl span{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pl em{font-style:normal;color:${a}}
.motto{position:absolute;left:0;right:0;bottom:30px;text-align:center;font-size:24px;letter-spacing:10px;color:#9a9aa8;font-weight:600;font-style:italic}
.motto div{display:inline}.motto div+div:before{content:"  "}
</style></head><body><div class="bg"></div>
${art ? `<div class="art" style="background-image:url('${art}')"></div>` : ""}
<div class="head"><svg class="crown" viewBox="0 0 74 46"><path d="M4 40 L10 12 L24 26 L37 4 L50 26 L64 12 L70 40 Z" fill="none" stroke="#bdbdc9" stroke-width="4" stroke-linejoin="round"/><rect x="6" y="40" width="62" height="5" fill="#bdbdc9"/></svg>
 <div class="title ru silver">${esc(s.title)}</div><div class="tag">${esc(s.tagline)}</div>
 <div class="month ru"><span>${MONTHS[month - 1].toUpperCase()}<b>${year}</b></span></div>
 ${champion ? `<div class="champ">LAST MONTH'S CHAMPION: <b>${esc(champion)}</b></div>` : ""}</div>
<div class="main">
<div class="cal"><div class="wd ru">${["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"].map((d) => `<div>${d}</div>`).join("")}</div><div class="grid">${cells}</div></div>
<div class="stats">
 <div class="st"><div class="l">WORKOUTS</div><div class="v ru">${sessions} / ${s.goal}</div></div>
 <div class="st"><div class="l">CONSISTENCY</div><div class="v ru">${consistency}%</div>${minutesMonth ? `<div class="x">${Math.floor(minutesMonth / 60)}h ${minutesMonth % 60}m in gym</div>` : ""}</div>
 <div class="st"><div class="l">ALL TIME</div><div class="v ru">${total}</div><div class="x">streak ${streak} wk</div></div>
</div>
<div class="bottom">
 <div class="panel bodies">${bodySVG(regions, a, "front")}${bodySVG(regions, a, "back")}</div>
 <div class="panel legend" style="flex:1">${legend}</div>
 ${placeList ? `<div class="panel pls" style="flex:1.2"><div class="h ru">PLACES</div>${placeList}</div>` : ""}
</div>
</div>
<div class="motto">${motto}</div>
</body></html>`;
}

// ---------- simple fallback picture (used if the designed one can't be made) ----------

const FONT = {
  0: ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  2: ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  3: ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  4: ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  5: ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  6: ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  7: ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  9: ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
};
const PALETTE = [[255, 255, 255], [241, 243, 246], [124, 92, 255], [30, 35, 45], [255, 255, 255], [226, 232, 240], [140, 148, 160], [15, 23, 42]];

async function calendarPNG(year, month, gym, rest, todayNum) {
  const cell = 64, gap = 6, pad = 16, headH = 40, cols = 7;
  const first = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const rows = Math.ceil((first + daysInMonth) / 7);
  const W = pad * 2 + cols * cell + (cols - 1) * gap;
  const H = pad * 2 + headH + rows * cell + (rows - 1) * gap;
  const px = new Uint8Array(W * H);
  const rect = (x, y, w, h, c) => { for (let j = y; j < y + h; j++) px.fill(c, j * W + x, j * W + x + w); };
  const text = (str, cx, cy, scale, c) => {
    let x0 = Math.round(cx - (str.length * 6 * scale - scale) / 2);
    const y0 = Math.round(cy - (7 * scale) / 2);
    for (const ch of str) {
      const g = FONT[ch];
      if (g) for (let r = 0; r < 7; r++) for (let k = 0; k < 5; k++) if (g[r][k] === "1") rect(x0 + k * scale, y0 + r * scale, scale, scale, c);
      x0 += 6 * scale;
    }
  };
  "MTWTFSS".split("").forEach((ch, i) => text(ch, pad + i * (cell + gap) + cell / 2, pad + headH / 2 - 4, 3, 6));
  for (let d = 1; d <= daysInMonth; d++) {
    const i = first + d - 1;
    const x = pad + (i % 7) * (cell + gap);
    const y = pad + headH + Math.floor(i / 7) * (cell + gap);
    if (d === todayNum) rect(x - 3, y - 3, cell + 6, cell + 6, 7);
    rect(x, y, cell, cell, gym.has(d) ? 2 : rest.has(d) ? 5 : 1);
    text(String(d), x + cell / 2, y + cell / 2, 3, gym.has(d) ? 4 : 3);
  }
  const raw = new Uint8Array((W + 1) * H);
  for (let y = 0; y < H; y++) raw.set(px.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
  const idat = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, W);
  dv.setUint32(4, H);
  ihdr.set([8, 3, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("PLTE", new Uint8Array(PALETTE.flat())), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC_TABLE[(c ^ out[i]) & 0xff] ^ (c >>> 8);
  dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

// ---------- helpers ----------

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function sha256(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function webhookSecret(token) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`hook:${token}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
