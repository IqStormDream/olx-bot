// Perfecto Gym: Telegram gym log bot on a free Cloudflare Worker.
//
// Setup in Cloudflare (this worker > Settings):
//   Variables and Secrets:
//     BOT_TOKEN     (secret) token of the gym bot from @BotFather
//     CF_ACCOUNT_ID (text)   your Cloudflare account ID   (for the designed calendar picture)
//     CF_API_TOKEN  (secret) API token with "Browser Run - Edit" permission (same)
//   Bindings: KV namespace, variable name GYM
//   Trigger events: one Cron "*/30 * * * *"  (every 30 min: missed-exit check,
//                   08:00 morning message, 21:00 evening check, sudden challenge, all Tashkent time)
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
  challenges: true, // sudden challenges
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
      ctx.waitUntil(checkin(shared(env, "c", ctx), chatId, url.searchParams.get("e"), (url.searchParams.get("p") || "Gym").slice(0, 30)).catch((e) => console.log("checkin error", e && e.stack)));
      return new Response("ok");
    }

    if (url.pathname === "/app" || url.pathname === "/app/api") return appRequest(request, shared(env, "a", ctx), ctx, url);
    if (url.pathname === "/me" || url.pathname === "/me/api") return memberRequest(request, shared(env, "m", ctx), ctx, url);

    if (url.pathname === "/hook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      env = shared(env, "b", ctx);
      ctx.waitUntil(handle(update, env).then(() => saved(env)).catch(async (e) => {
        const from = update.message?.chat.id || update.callback_query?.message?.chat.id;
        if (!(await notSaved(env, from, e))) console.log("error", e && e.stack);
      }));
      return new Response("ok");
    }

    return new Response("Perfecto Gym is running.");
  },

  // Evening check at 21:00 Tashkent: ask if today isn't logged yet.
  async scheduled(event, env, ctx) {
    if (!env.GYM) return;
    env = shared(env, "c", ctx);
    await loadPrices(env);
    await loadBase(env);
    const everyone = JSON.parse((await env.GYM.get("chats")) || "[]");
    for (const id of everyone) await env.GYM.fold(id).catch((e) => console.log("fold", e && e.stack));
    const chats = []; // paused people get no messages
    for (const id of everyone) if (!isPausedPlayer({ game: await getJSON(env, `${id}:game`, {}), adm: await getJSON(env, `${id}:adm`, {}) }) && !onBreak(await getJSON(env, `${id}:game`, {}))) chats.push(id);
    if (event.cron === "*/30 * * * *") {
      // One cron for everything: missed exits every 30 min, morning at 08:00, evening at 21:00.
      for (const chatId of chats) await watchSession(env, chatId).catch((e) => console.log("watch", e && e.stack));
      const t = new Date(Date.now() + 5 * 3600 * 1000);
      const h = t.getUTCHours(), m = t.getUTCMinutes();
      await suddenRound(env, chats, t).catch((e) => console.log("sudden", e && e.stack));
      if (h === 21 && m >= 30) await eveningNote(env).catch((e) => console.log("evening", e && e.stack));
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
      if ((await getJSON(env, `${chatId}:runs`, [])).some((r) => r.date === today())) continue;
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
  await loadPrices(env);
  await loadBase(env);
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
    // The welcome message has the menu. Anything else they sent (a lift, a run) still gets handled.
    if ((await firstLook(env, chatId)) && /^\/(start|menu)/.test(text)) return bottomBar(env, chatId, true);
    if (await isPaused(env, chatId)) return;
    await bottomBar(env, chatId, /^\/(start|menu)/.test(text));
    if (BAR[text]) {
      await env.GYM.delete(`${chatId}:awaiting`);
      const go = BAR[text];
      if (go === "g_menu") return sendMenu(env, chatId, true);
      if (go === "g_month") return sendCalendar(env, chatId, today().slice(0, 7));
      if (go === "y_home") return (await isAdmin(env, chatId)) ? openApp(env, chatId) : sendMenu(env, chatId);
      return player(env, chatId, 0, go);
    }

    if (text.startsWith("/")) {
      await env.GYM.delete(`${chatId}:awaiting`);
      const cmd = text.slice(1).split(/[\s@]/)[0].toLowerCase();
      if (cmd === "admin") return (await isAdmin(env, chatId)) ? openApp(env, chatId) : sendMenu(env, chatId);
      const direct = { status: "z_status", shop: "z_shop", crystals: "z_types", challenge: "z_ch", run: "z_run", rewards: "z_rew" }[cmd];
      if (direct) return player(env, chatId, 0, direct);
      return cmd === "cancel" ? showMenu(env, chatId) : sendMenu(env, chatId, true);
    }
    const awaiting = await env.GYM.get(`${chatId}:awaiting`);
    if (awaiting) return handleAnswer(env, chatId, awaiting, msg);

    if (/^(run|running|jog|cardio|yugurish|бег)(\s|$)/i.test(text)) return logRun(env, chatId, parseRun(text));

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
  await firstLook(env, chatId);
  if (await isPaused(env, chatId)) return;

  await bottomBar(env, chatId, false);
  if (data === "g_menu") return sendMenu(env, chatId, true);
  if (data.startsWith("y_")) return admin(env, chatId, msgId, data);
  if (data.startsWith("z_")) return player(env, chatId, msgId, data);

  if (data === "g_menu") return showMenu(env, chatId);
  if (data.startsWith("pl_")) return pickPlace(env, chatId, msgId, data.slice(3));
  if (data.startsWith("lv_")) return leaveAnswer(env, chatId, msgId, data.slice(3));
  if (data === "g_what") return send(env, chatId, await whatToTrain(env, chatId), { reply_markup: keyboard([[["Trained today", "g_today"], ["Menu", "g_menu"]]]) });
  if (data === "g_prog" || data.startsWith("pg_") || data.startsWith("lc_")) return progressAction(env, chatId, data);
  if (data.startsWith("yr_")) return sendYear(env, chatId, data.slice(3));
  if (data.startsWith("st_")) return sendCalendar(env, chatId, data.slice(3), chatId, true);
  if (/^(g_friends|fc_|fa_|fy_|fn_|fr_|fp_|fcal_|frm_|fx_|fl_)/.test(data)) return friendsAction(env, chatId, data);
  if (data === "g_today") return startPicker(env, chatId, today());
  if (data === "g_missed") return showMissed(env, chatId);
  if (data.startsWith("md_")) return startPicker(env, chatId, data.slice(3));
  if (data.startsWith("mt_")) return togglePicker(env, chatId, msgId, data.slice(3));
  if (data === "g_month") return sendCalendar(env, chatId, today().slice(0, 7));
  if (data.startsWith("old_")) return sendCalendar(env, chatId, data.slice(4), chatId, false, true);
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
  return sendMenu(env, chatId, false);
}

// The first time someone uses the new version: keep a copy of their data and tell them where they stand.
async function firstLook(env, chatId) {
  const e = await ensureGame(env, chatId);
  if (!e) return false;
  await send(env, chatId, welcomeText(e.p, e.c), { reply_markup: keyboard(MAIN_MENU) });
  if (await isAdmin(env, chatId)) await send(env, chatId, "You're the admin. Send /admin to open your panel.");
  return true;
}

async function isPaused(env, chatId) {
  if (!isPausedPlayer({ game: await getJSON(env, `${chatId}:game`, {}), adm: await getJSON(env, `${chatId}:adm`, {}) }) || (await isAdmin(env, chatId))) return false;
  await send(env, chatId, "Your account is paused. Your progress is safe. Write to Perfecto if you want to come back.");
  return true;
}

function keyboard(rows) {
  // "app:/me" opens a page of the app instead of sending a tap to the bot.
  const btn = ([text, data]) => (data.startsWith("app:") ? { text, web_app: { url: BASE + data.slice(4) } } : { text, callback_data: data });
  return { inline_keyboard: rows.map((row) => row.filter(([, d]) => BASE || !d.startsWith("app:")).map(btn)).filter((row) => row.length) };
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
  const before = calc(await loadPlayer(env, chatId));
  const days = await setDay(env, chatId, pending.date, info);
  await env.GYM.delete(`${chatId}:pending`);
  const me = await loadPlayer(env, chatId, { days });
  const now = calc(me), streak = weekStreak(me, now);
  const st = stats(days);
  const what = info.muscles.length ? ` (${info.muscles.join(", ")})` : "";
  const where = place ? ` at ${place}` : "";
  await send(env, chatId, `Logged ${pending.date === today() ? "today" : prettyDate(pending.date)} as a gym day${esc(what + where)}.\nThis month: ${st.thisMonth.length} / ${s.goal}. This week: ${plural(st.thisWeek.length, "session")}.\nWeekly streak: ${plural(streak, "week")} in a row.\n${gainText(before, now)}`);
  await afterGymDay(env, chatId);
  await afterXP(env, chatId, { days });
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
    await afterXP(env, chatId, { days });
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
  const before = calc(await loadPlayer(env, chatId));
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
  const { c } = await afterXP(env, chatId, { lifts: lifts.slice(-1000) });
  return `${text}\n${gainText(before, c)}`;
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
  // Only the owner has records from before the bot.
  const prs = (await env.GYM.get(`${chatId}:seeded`)) ? JSON.parse(JSON.stringify(HISTORY.prs)) : {};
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
      if (["morning", "nudges", "weekly", "challenges"].includes(k)) s[k] = s[k] === false;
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
      [[`Sudden challenges: ${on("challenges")}`, "nt_challenges"]],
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
  if (["run", "reward", "question"].includes(what) || what.startsWith("adm:")) return gameAnswer(env, chatId, what, msg);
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
async function sendCalendar(env, ownerId, ym, toChat = ownerId, story = false, classic = false) {
  const chatId = toChat;
  const friend = ownerId !== toChat;
  const days = await getJSON(env, `${ownerId}:days`, {});
  const s = await getSettings(env, ownerId);
  const [y, m] = ym.split("-").map(Number);
  const st = stats(days);
  const who = await loadPlayer(env, ownerId, { days });
  st.streak = weekStreak(who, calc(who)); // counts streak shields too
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
  else nav.push(story ? [["Normal size", `cal_${ym}`], ["🗓 Whole year", `yr_${ym.slice(0, 4)}`]] : [["📲 Instagram Story", `st_${ym}`], ["🗓 Whole year", `yr_${ym.slice(0, 4)}`]]);

  if (!friend) nav.splice(1, 0, [classic ? ["💎 Crystal look", `cal_${ym}`] : ["Classic look", `old_${ym}`]]);
  if (!classic) {
    const card = monthCard(who, calc(who), ym, { story });
    return sendCard(env, chatId, card.html, card.h, caption, keyboard(nav));
  }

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
  await saved(env);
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
  const theirs = await getSettings(env, otherId);
  if (theirs.shareDays === false || (data.startsWith("fp_") && theirs.sharePrs === false)) return send(env, chatId, "They keep that private.", { reply_markup: keyboard([back]) });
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

async function screenshot(env, html, width = 1536, height = 1024, tries = 3) {
  for (const path of ["browser-run", "browser-rendering", "browser-run"].slice(0, tries)) {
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
      if (res.status === 429 && tries > 1) await new Promise((r) => setTimeout(r, 10000)); // free plan: wait and retry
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
  if ((await getSettings(env, chatId)).shareDays === false) return; // they keep their training private
  const myName = (await env.GYM.get(`${chatId}:name`)) || "Your friend";
  for (const f of await getJSON(env, `${chatId}:friends`, [])) {
    const fs = await getSettings(env, f);
    if (fs.nudges === false) continue;
    if (onBreak(await getJSON(env, `${f}:game`, {}))) continue;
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
      if (id !== chatId && (await getSettings(env, id)).shareDays === false) continue;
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
    if (id !== chatId && (await getSettings(env, id)).shareDays === false) continue; // they keep it private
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
  [["Compare photos", "pg_cmp"], ["Month and year", "pg_year"]],
  [["Back", "g_menu"]],
];

async function progressAction(env, chatId, data) {
  const s = await getSettings(env, chatId);
  if (data === "g_prog") return send(env, chatId, "<b>Progress</b>", { reply_markup: keyboard(PROGRESS_MENU) });

  if (data === "pg_year") return sendYear(env, chatId, today().slice(0, 4));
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
  await saved(env);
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
  await saved(env);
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

// ---------- safe storage for the bot and the app together ----------
//
// Cloudflare's KV can show an old copy for up to a minute in another location. The bot, the timer,
// the member app and the admin app can run in different places, so a plain "read, change, write"
// could wipe what the person just did somewhere else.
// So every change goes to a short diary (<id>:j:<side>). Only one side writes each diary.
// Every read puts the diaries on top of the main copy, so no change gets lost.
// The main keys keep their old format. They get the change on the next read after two minutes,
// at the latest with the timer half an hour later.
//
// Cloudflare allows one save a second for each record, and 1,000 saves a day on the free plan.
// So everything one tap changes is collected and saved once, before any answer goes out.

const SYNCED = { days: "map", settings: "map", game: "map", prs: "map", lifts: "list", runs: "list", chlog: "list", friends: "set", chnow: "one" };
const SIDES = ["b", "c", "m", "a"]; // bot, timer, member app, admin app
const DIARY_KEEP = 14 * 86400000, DIARY_FRESH = 120000;
const LAST_DIARY = new Map(); // what this machine saved last, for taps that arrive at the same moment
const pauseMs = (ms) => new Promise((ok) => setTimeout(ok, ms));
const itemKey = (x) => (x && typeof x === "object" && x.u ? x.u : JSON.stringify(x));

function applyDiary(kind, base, patches) {
  if (kind === "one") { for (const p of patches) base = p.d ? null : p.v; return base; }
  if (kind === "map") {
    const o = { ...(base || {}) };
    for (const p of patches) if (p.d) delete o[p.i]; else o[p.i] = p.v;
    return o;
  }
  let l = [...(base || [])];
  for (const p of patches) {
    const at = l.findIndex((x) => itemKey(x) === p.i);
    if (p.d) { for (let n = l.filter((x) => itemKey(x) === p.i).length; n > (p.c || 0); n--) l.splice(l.findIndex((x) => itemKey(x) === p.i), 1); }
    else if (at < 0) l.push(p.v);
    else if (kind === "list") l[at] = p.v;
  }
  return l;
}

function diffDiary(kind, prev, next) {
  if (kind === "one") return JSON.stringify(prev) === JSON.stringify(next) ? [] : next === null ? [{ d: 1 }] : [{ v: next }];
  const out = [];
  if (kind === "map") {
    prev = prev || {};
    for (const k of Object.keys(next)) if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) out.push({ i: k, v: next[k] });
    for (const k of Object.keys(prev)) if (!(k in next)) out.push({ i: k, d: 1 });
    return out;
  }
  const count = (l) => { const m = new Map(); for (const x of l) m.set(itemKey(x), (m.get(itemKey(x)) || 0) + 1); return m; };
  const was = count(prev || []), old = new Map((prev || []).map((x) => [itemKey(x), JSON.stringify(x)]));
  const left = new Map(was);
  next.forEach((x) => {
    const k = itemKey(x);
    if (left.get(k) > 0) { left.set(k, left.get(k) - 1); if (old.get(k) !== JSON.stringify(x)) out.push({ i: k, v: x }); return; }
    if (kind === "list" && !x.u) x.u = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    out.push({ i: itemKey(x), v: x });
  });
  for (const [k, n] of left) if (n > 0) out.push({ i: k, d: 1, c: was.get(k) - n });
  return out;
}

// Two copies of the same diary become one. Of several changes to the same thing only the newest stays.
function joinDiary(a, b, now) {
  const seen = new Set(), out = [];
  for (const p of [...a, ...b].sort((x, y) => x.t - y.t)) {
    const key = JSON.stringify(p);
    if (p.t <= now - DIARY_KEEP || seen.has(key)) continue;
    seen.add(key); out.push(p);
  }
  const newest = new Map();
  for (const p of out) if (p.c === undefined || !p.c) newest.set(`${p.k}|${p.i}`, p);
  // Old list items have no id of their own ("leave 1 of 2 copies"), so those all stay.
  return out.filter((p) => p.c || newest.get(`${p.k}|${p.i}`) === p || (SYNCED[p.k] === "list" && !(p.v && p.v.u)));
}

function shared(env, side, ctx) {
  const kv = env.GYM;
  if (!kv || kv.isShared) return env;
  const base = new Map(), diaries = new Map(), dirty = new Map();
  let timer = null, saving = Promise.resolve();
  const part = (key) => { const m = /^(\d+):([a-z]+)$/.exec(key); return m && SYNCED[m[2]] ? { id: m[1], k: m[2], kind: SYNCED[m[2]] } : null; };
  const diary = (id) => {
    if (!diaries.has(id)) diaries.set(id, Promise.all(SIDES.map((s) => kv.get(`${id}:j:${s}`))).then((l) => {
      const o = {};
      SIDES.forEach((s, i) => { o[s] = l[i] ? JSON.parse(l[i]) : []; });
      const near = LAST_DIARY.get(`${id}:j:${side}`);
      if (near) o[side] = joinDiary(o[side], near, Date.now());
      return o;
    }));
    return diaries.get(id);
  };
  const all = (d, k) => SIDES.flatMap((s) => d[s]).filter((p) => p.k === k && p.t > Date.now() - DIARY_KEEP).sort((a, b) => a.t - b.t);
  // Cloudflare says no when a record was saved less than a second ago. Wait and try again.
  const save = async (key, value, opt) => {
    for (let n = 0; ; n++) {
      try { return await (opt ? kv.put(key, value, opt) : kv.put(key, value)); }
      catch (e) { if (n >= 3) { const x = new Error(`not saved: ${key.replace(/\d+/, "N")} ${e && e.message}`); x.notSaved = true; throw x; } await pauseMs(1100 + n * 700); }
    }
  };
  const read = async (key, q) => {
    const d = await diary(q.id);
    if (!base.has(key)) base.set(key, kv.get(key));
    const raw = await base.get(key), list = all(d, q.k);
    const main = raw === null || raw === undefined ? null : JSON.parse(raw);
    if (!list.length) return main;
    // Bring the main copy up to date with changes that are older than two minutes.
    const old = applyDiary(q.kind, main, list.filter((p) => p.t < Date.now() - DIARY_FRESH));
    if (JSON.stringify(old) !== JSON.stringify(main)) {
      base.set(key, Promise.resolve(old === null ? null : JSON.stringify(old)));
      try { if (old === null) await kv.delete(key); else await kv.put(key, JSON.stringify(old)); } catch { /* the next read does it */ }
    }
    return applyDiary(q.kind, main, list);
  };
  const flush = () => (saving = saving.catch(() => {}).then(async () => {
    const ids = [...dirty.entries()]; dirty.clear();
    let bad = null;
    for (const [id, mine] of ids) {
      const key = `${id}:j:${side}`;
      try {
        const now = await kv.get(key), near = LAST_DIARY.get(key) || [];
        const list = joinDiary([...(now ? JSON.parse(now) : []), ...near], mine, Date.now());
        LAST_DIARY.delete(key); LAST_DIARY.set(key, list);
        if (LAST_DIARY.size > 300) LAST_DIARY.delete(LAST_DIARY.keys().next().value);
        await save(key, JSON.stringify(list));
      } catch (e) {
        // It was not saved, so nobody may see it as saved.
        const no = new Set(mine.map((p) => JSON.stringify(p)));
        if (LAST_DIARY.has(key)) LAST_DIARY.set(key, LAST_DIARY.get(key).filter((p) => !no.has(JSON.stringify(p))));
        diaries.delete(id); for (const k of [...base.keys()]) if (k.startsWith(`${id}:`)) base.delete(k);
        bad = e;
      }
    }
    if (bad) throw bad;
  }));
  const write = async (key, q, next) => {
    const prev = await read(key, q), d = await diary(q.id);
    const patches = diffDiary(q.kind, prev, next);
    if (!patches.length) return;
    const t = Math.max(Date.now(), Math.max(0, ...all(d, q.k).map((p) => p.t)) + 1);
    const mine = patches.map((p) => ({ t, k: q.k, ...p }));
    d[side] = [...d[side], ...mine];
    dirty.set(q.id, [...(dirty.get(q.id) || []), ...mine]);
    // Saved before the answer goes out. This is the safety net for work that sends no answer.
    if (ctx && !timer) { timer = pauseMs(400).then(() => { timer = null; return flush(); }).catch((e) => console.log("save", e && e.message)); ctx.waitUntil(timer); }
  };
  return {
    ...env,
    GYM: {
      isShared: true, raw: kv, flush,
      async get(key, type) {
        const q = type ? null : part(key);
        if (!q) return type ? kv.get(key, type) : kv.get(key);
        const v = await read(key, q);
        return v === null ? null : JSON.stringify(v);
      },
      async put(key, value, opt) {
        const q = part(key);
        return q ? write(key, q, JSON.parse(value)) : save(key, value, opt);
      },
      async delete(key) {
        const q = part(key);
        return q && q.kind === "one" ? write(key, q, null) : kv.delete(key);
      },
      // The timer calls this for everyone, so the main copies are never more than half an hour behind.
      async fold(id) {
        const d = await diary(String(id)), now = Date.now();
        const keys = new Set(SIDES.flatMap((s) => d[s]).filter((p) => p.t < now - DIARY_FRESH && p.t > now - 65 * 60000).map((p) => p.k));
        for (const k of keys) await read(`${id}:${k}`, part(`${id}:${k}`));
      },
      forget(id) {
        dirty.delete(String(id)); diaries.delete(String(id));
        for (const s of SIDES) LAST_DIARY.delete(`${id}:j:${s}`);
        for (const k of [...base.keys()]) if (k.startsWith(`${id}:`)) base.delete(k);
      },
    },
  };
}

// Before anything is sent: first save. Nobody should read "saved" when it isn't.
const saved = async (env) => { if (env.GYM && env.GYM.flush) await env.GYM.flush(); };
let toldOwner = "";
async function notSaved(env, id, e) {
  if (!e || !e.notSaved) return false;
  console.log("not saved", e.message);
  const tell = (chat_id, text) => tg(env, "sendMessage", { chat_id, text }).catch(() => {});
  if (id) await tell(id, "I couldn't save that just now. Please send it again in a few minutes.");
  const day = today(), boss = await ownerId(env).catch(() => 0);
  if (boss && toldOwner !== day) { toldOwner = day; await tell(boss, "Some saves were refused by Cloudflare. If this keeps happening, the free plan's 1,000 saves a day are used up. It starts again at 05:00."); }
  return true;
}

// =====================================================================
// LEVELS, COINS, CRYSTAL, CHALLENGES, SHOP, ADMIN
//
// XP is never stored as a number. It is worked out every time from what each
// person already logged (days, lifts, runs, finished challenges), so everyone
// keeps their progress and fixing a day also fixes the XP.
// New data lives in its own keys: <id>:game, <id>:runs, <id>:chnow, <id>:chlog.
// The old keys (days, lifts, prs, settings, friends...) keep their old format.
// Before the first change for a person, all their old data is copied to backup:v1:<id>.
// =====================================================================

const STATS = ["Discipline", "Strength", "Core", "Endurance", "Power"]; // order = corners of the crystal
const COLOURS = {
  emerald: { n: "Emerald", p: 0 }, ruby: { n: "Ruby", p: 1500 }, sapphire: { n: "Sapphire", p: 1500 }, amethyst: { n: "Amethyst", p: 1500 },
  topaz: { n: "Topaz", p: 1500 }, lime: { n: "Lime", p: 1500 }, rose: { n: "Rose", p: 1500 }, ice: { n: "Ice", p: 1500 },
  sunset: { n: "Sunset", p: 3000 }, aurora: { n: "Aurora", p: 3000 }, night: { n: "Night", p: 5000, lv: 10 }, diamond: { n: "Diamond", p: 5000, lv: 10 },
};
const TYPES = { rough: { n: "Rough", lv: 1 }, gem: { n: "Gem", lv: 3 }, mirror: { n: "Mirror", lv: 8 }, crown: { n: "Crown", lv: 15 }, star: { n: "Star", lv: 25 } };
const REWARDS = [
  [25, "Streak shield", "It covers one empty week, so your weekly streak survives."],
  [50, "Gold core", "Your crystal now glows from the inside. Coins can't buy it. You get it by showing up."],
  [75, "Double XP", "Pick one day each month when training counts twice."],
  [100, "Challenger", "You can send your friends sudden challenges for free."],
];
const PRICE = { shield: 400, challenge: 150 };
const EXERCISES = {
  push: { n: "push-ups", tiers: [5, 10, 20, 30], sec: 0.5 },
  squat: { n: "squats", tiers: [10, 20, 30, 40], sec: 0.5 },
  situp: { n: "sit-ups", tiers: [10, 15, 20, 30], sec: 0.6 },
  lunge: { n: "lunges", tiers: [10, 15, 20, 30], sec: 0.6 },
  plank: { n: "second plank", tiers: [20, 30, 45, 60], hold: true },
};
const FEATURES = {
  run: ["Run tracking", true], shop: ["Shop", true], chal: ["Sudden challenges", true],
  boost: ["Double XP", false], core: ["Gold core", false], maker: ["Challenger", false],
  types: ["All crystal types", false], rare: ["Night and Diamond at any level", false],
};
const DURATIONS = [[1, "1 day"], [7, "7 days"], [30, "30 days"], [0, "forever"]];
const STAT_OF = {
  chest: "Strength", back: "Strength", biceps: "Strength", arms: "Strength", forearms: "Strength", lats: "Strength",
  shoulders: "Power", triceps: "Power", legs: "Power", traps: "Power", glutes: "Power", quads: "Power", hamstrings: "Power", calves: "Power",
  abs: "Core", core: "Core",
};

const MAIN_MENU = [
  [["📱 Open my gym", "app:/me"]],
  [["⚔️ Start today's quest", "z_quest"]],
  [["💎 My status", "z_status"], ["🏃 Log a run", "z_run"]],
  [["🏋️ Log a lift", "g_lift"], ["📅 This month", "g_month"]],
  [["⚡ Challenge", "z_ch"], ["🏆 Rewards", "z_rew"]],
  [["🛒 Shop", "z_shop"], ["👥 Friends", "g_friends"]],
  [["📈 Progress", "g_prog"], ["⚙️ More", "z_more"]],
];
const MORE_MENU = [
  [["Trained today", "g_today"], ["Add a missed day", "g_missed"]],
  [["What to train", "g_what"], ["My PRs", "g_prs"]],
  [["Fix a mistake", "g_fix"], ["Settings", "g_settings"]],
  [["Ask a question", "z_ask"]],
  [["🏠 Menu", "g_menu"]],
];

const HOME = ["🏠 Menu", "g_menu"];
const num = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const monday = (d) => addDays(d, -((new Date(d + "T00:00:00Z").getUTCDay() + 6) % 7));
const statPoints = (xp) => 10 + Math.floor(35 * Math.sqrt(Math.max(0, xp) / 700));
const levelOf = (xp) => Math.floor((1 + Math.sqrt(1 + (4 * xp) / 75)) / 2);
const levelStart = (n) => 75 * n * (n - 1);
function hash(s) { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); return (h ^ (h >>> 15)) >>> 0; }

// ---------- working out a player's level ----------

async function loadPlayer(env, id, over = {}) {
  const g = (k, f) => (k in over ? over[k] : getJSON(env, `${id}:${k}`, f));
  const [days, lifts, runs, game, chlog, adm, prev, seeded, name, settings] = await Promise.all([
    g("days", {}), g("lifts", []), g("runs", []), g("game", null), g("chlog", []), g("adm", {}), g("prev", 0),
    env.GYM.get(`${id}:seeded`), env.GYM.get(`${id}:name`), getSettings(env, id),
  ]);
  // An answer the admin trusted counts, even before the person's own record is saved again.
  for (const q of chlog) if (q.wait && (adm.trusted || []).includes(q.date)) { delete q.wait; q.ok = true; }
  return { id, days, lifts, runs, game: game || {}, adm, isNew: !game, chlog, prev: +prev || 0, seeded: !!seeded, name: name || "Friend", s: settings };
}

// <id>:adm holds everything the admin gave or switched. Only the admin writes it, so nothing the
// person does in the bot at the same moment can overwrite a gift.
const boosted = (p, d) => (p.adm.boosts || []).some((b) => d >= b.from && d <= b.to)
  || (p.game.boosts || []).some((b) => d >= b.from && d <= b.to && !(p.adm.cut && d >= p.adm.cut && b.to > b.from));
const onBreak = (game) => (game?.breaks || []).some((b) => b.from <= today() && b.to >= today());
const flagOf = (p, key) => p.adm.flags?.[key] || (p.adm.reset ? undefined : p.game.flags?.[key]);
const isPausedPlayer = (p) => ("paused" in p.adm ? p.adm.paused : !!p.game.paused);
const isCounted = (p) => ("countMode" in p.adm ? p.adm.countMode : !!p.game.countMode);

function feature(p, key) {
  const f = flagOf(p, key);
  if (f && (!f.until || f.until >= today())) return f.on;
  return FEATURES[key][1];
}

// How often each date had a new record. The first entry of a lift doesn't count.
function prDates(p) {
  const best = p.seeded ? JSON.parse(JSON.stringify(HISTORY.prs)) : {};
  const out = {};
  for (const l of p.lifts) {
    const b = best[l.name];
    if (!b) best[l.name] = l;
    else if (l.kg > b.kg || (l.kg === b.kg && l.reps > b.reps)) { best[l.name] = l; out[l.date] = (out[l.date] || 0) + 1; }
  }
  return out;
}

// upto: work it out as it was on that date.
function calc(p, upto = "9999") {
  const xp = { Discipline: 0, Strength: 0, Core: 0, Endurance: 0, Power: 0 };
  const prs = prDates(p);
  const liftsOn = {};
  for (const l of p.lifts) (liftsOn[l.date] = liftsOn[l.date] || new Set()).add(l.name);

  // Workouts from before the bot have no dates, so they always count.
  for (const k of ["Strength", "Power", "Core"]) xp[k] += p.prev * 25;
  xp.Discipline += p.prev * 25;

  const gym = Object.keys(p.days).filter((d) => d <= upto && dayInfo(p.days[d]).type === "gym").sort();
  for (const d of gym) {
    const muscles = dayInfo(p.days[d]).muscles || [];
    let gain = 50 + 15 * Math.min(3, muscles.length) + 10 * Math.min(5, liftsOn[d]?.size || 0) + 20 * Math.min(3, prs[d] || 0);
    if (boosted(p, d)) gain *= 2;
    let to = [...new Set(muscles.map((m) => STAT_OF[m.toLowerCase()]).filter(Boolean))];
    if (!to.length) to = ["Strength", "Power", "Core"];
    for (const k of to) xp[k] += gain / to.length;
  }

  // One run a day counts (the longest one).
  const runs = {};
  for (const r of p.runs) if (r.date <= upto && (!runs[r.date] || r.min > runs[r.date].min)) runs[r.date] = r;
  let far = 0;
  for (const d of Object.keys(runs).sort()) {
    let gain = 50 + Math.min(60, Math.round(runs[d].min));
    if (runs[d].km > far) { if (far) gain += 20; far = runs[d].km; }
    if (boosted(p, d)) gain *= 2;
    xp.Endurance += gain;
  }

  const active = [...new Set([...gym, ...Object.keys(runs)])].sort();
  xp.Discipline += active.length * 25;
  const weeks = {};
  for (const d of active) weeks[monday(d)] = (weeks[monday(d)] || 0) + 1;
  xp.Discipline += Object.values(weeks).filter((n) => n >= 3).length * 100;
  const done = p.chlog.filter((c) => c.ok && c.date <= upto);
  xp.Discipline += done.length * 40;

  const total = Math.round(Object.values(xp).reduce((a, b) => a + b, 0));
  const level = levelOf(total);
  const pts = p.game.pts || {};
  const stats = {};
  for (const k of STATS) stats[k] = statPoints(xp[k]) + (upto === "9999" ? pts[k] || 0 : 0);
  const spentPts = Object.values(pts).reduce((a, b) => a + b, 0);
  return {
    xp, total, level, stats, gym, runs, active, weeks,
    into: total - levelStart(level), need: 150 * level, left: levelStart(level + 1) - total,
    coins: Math.max(0, 100 * active.length + 50 * done.length + (p.game.giftCoins || 0) + (p.adm.coins || 0) - (p.game.spent || 0) - (p.game.buys || []).reduce((n, b) => n + b.n, 0)),
    points: Math.max(0, 3 * (level - 1) - spentPts),
  };
}

const hasCore = (p, c) => c.stats.Discipline >= 50 || !!p.game.core || !!p.adm.core || feature(p, "core");
const hasMaker = (p, c) => c.stats.Discipline >= 100 || feature(p, "maker");
const typeOpen = (p, c, t) => c.level >= TYPES[t].lv || (p.game.types || []).includes(t) || (p.adm.types || []).includes(t) || feature(p, "types");
const colourLevel = (p, c, k) => !COLOURS[k].lv || c.level >= COLOURS[k].lv || feature(p, "rare");
const owns = (p, k) => k === "emerald" || (p.game.colours || []).includes(k) || (p.adm.colours || []).includes(k);
function look(p, c) {
  const kind = p.game.type && typeOpen(p, c, p.game.type) ? p.game.type : c.level >= 3 ? "gem" : "rough";
  const col = p.game.colour && owns(p, p.game.colour) ? p.game.colour : "emerald";
  return { kind, col, gold: hasCore(p, c) ? 1 : 0, vals: shape(c.stats) };
}
// The crystal shows the balance of the stats. Above 50 it is scaled so it always fits.
function shape(stats, max) {
  const m = Math.max(50, max || Math.max(...Object.values(stats)));
  return STATS.map((k) => Math.round((stats[k] / m) * 50));
}

function shields(p, c) { return (p.game.shields || 0) + (p.adm.shields || 0) + (c.stats.Discipline >= 25 ? 1 : 0); }
// Weeks in a row with training. Each shield covers one empty week.
function weekStreak(p, c) {
  let left = shields(p, c), n = 0, w = monday(today());
  if (!c.weeks[w]) w = addDays(w, -7); // this week isn't over yet
  for (let i = 0; i < 260; i++, w = addDays(w, -7)) {
    if (c.weeks[w]) n++;
    else if ((p.game.breaks || []).some((b) => b.from <= addDays(w, 6) && b.to >= w)) continue;
    else if (left > 0 && Object.keys(c.weeks).some((x) => x < w)) left--;
    else break;
  }
  return Math.max(n, stats(p.days).streak); // never less than the bot showed before
}

function questFor(p) {
  const list = lastTrainedMap(p.days, p.s.muscles).sort((x, y) => y.ago - x.ago);
  if (!list.length) return { muscles: [] };
  const skip = p.game.swap?.date === today() ? p.game.swap.n : 0;
  const top = list[skip % list.length];
  const name = PAIRS[top.m.toLowerCase()];
  const partner = name && list.find((x) => x.m.toLowerCase() === name.toLowerCase());
  return { muscles: [top, partner].filter(Boolean).map((x) => x.m) };
}

// Every purchase is kept, so it can be undone for a day.
function addBuy(p, what, n) { p.game.buys = [...(p.game.buys || []), { id: Math.random().toString(36).slice(2, 9), what, n, t: Date.now() }].slice(-300); }
async function saveGame(env, id, game) { await env.GYM.put(`${id}:game`, JSON.stringify(game)); }

// First time a person is seen by the new version: back up their data, then open their game record.
async function ensureGame(env, id) {
  if (await env.GYM.get(`${id}:game`)) return null;
  const copy = {};
  for (const k of ["days", "lifts", "prs", "prev", "settings", "weights", "friends", "milestones", "photos", "seeded", "name"]) copy[k] = await env.GYM.get(`${id}:${k}`);
  if (!(await env.GYM.get(`backup:v1:${id}`))) await env.GYM.put(`backup:v1:${id}`, JSON.stringify(copy));

  // An old bug gave friends the owner's bench record when they removed a lift. Put their own best back.
  const prs = JSON.parse(copy.prs || "{}");
  if (!copy.seeded && Object.values(prs).some((x) => x.date === "before the bot")) {
    const own = bestLifts(JSON.parse(copy.lifts || "[]"), {});
    await env.GYM.put(`${id}:prs`, JSON.stringify(own));
  }
  const p = await loadPlayer(env, id);
  const c = calc(p);
  p.game = { v: 1, lastLevel: c.level, lastDisc: REWARDS.filter((r) => c.stats.Discipline >= r[0]).length };
  await saveGame(env, id, p.game);
  return { p, c };
}

function bestLifts(lifts, start) {
  const best = JSON.parse(JSON.stringify(start));
  for (const l of lifts) {
    const b = best[l.name];
    if (!b || l.kg > b.kg || (l.kg === b.kg && l.reps > b.reps)) best[l.name] = { kg: l.kg, reps: l.reps, date: l.date };
  }
  return best;
}

function welcomeText(p, c) {
  const n = c.gym.length + p.prev;
  const kept = n ? `\n\n<b>Nothing was lost.</b> Your ${plural(n, "workout")} already ${n === 1 ? "counts" : "count"}, so you start at <b>level ${c.level}</b> with ${num(c.coins)} coins.` : "\n\nYou start at level 1. Your first workout moves you up fast.";
  return `<b>The gym bot has levels now</b>${kept}\n\nTraining, runs and challenges give XP and coins. Your five stats build your own crystal.\n\nOnce in a while you'll get a short sudden challenge, like 20 push-ups. You can turn them off in Settings > Notifications.\n\nPerfecto runs this bot. He can see your training days, level and how fast you answer challenges. He can't see your weights, body weight, photos or runs, unless a lift looks like a typing mistake.`;
}

// Call after anything that can give XP. Announces new levels and Discipline rewards once.
// With quiet = true nothing is sent. The app shows the news itself.
async function afterXP(env, id, over = {}, quiet = false) {
  const news = [];
  const p = await loadPlayer(env, id, over);
  const c = calc(p);
  if (p.isNew) return { p, c, news };
  const disc = REWARDS.filter((r) => c.stats.Discipline >= r[0]).length;
  const from = p.game.lastLevel || c.level, had = p.game.lastDisc || 0;
  if (c.level > from || disc > had) {
    p.game.lastLevel = Math.max(from, c.level);
    p.game.lastDisc = Math.max(had, disc);
    await saveGame(env, id, p.game);
  }
  if (c.level > from) {
    const opened = Object.keys(TYPES).filter((t) => TYPES[t].lv > from && TYPES[t].lv <= c.level);
    news.push({ k: "level", from, to: c.level, opened: opened.map((t) => TYPES[t].n) });
  }
  if (disc > had) news.push({ k: "reward", name: REWARDS[disc - 1][1], text: REWARDS[disc - 1][2] });
  if (quiet) return { p, c, news };
  if (c.level > from) {
    const opened = Object.keys(TYPES).filter((t) => TYPES[t].lv > from && TYPES[t].lv <= c.level);
    const text = `<b>Level ${c.level}!</b>\nYou have ${plural(c.points, "point")} to spend.` + (opened.length ? `\n<b>${opened.map((t) => TYPES[t].n).join(" and ")}</b> crystal is open.` : "");
    const kb = [[["💎 My status", "z_status"], ["⬆️ Spend points", "z_pts"]]];
    if (opened.length) kb.unshift([[`✨ Wear ${TYPES[opened[opened.length - 1]].n}`, `z_type_${opened[opened.length - 1]}`]]);
    await sendCard(env, id, levelCard(p, c, from), 485, text, keyboard(kb));
  }
  if (disc > had) {
    const r = REWARDS[disc - 1];
    await sendCard(env, id, rewardCard(p, c, r), 1230, `<b>${r[1]}</b> unlocked with ${c.stats.Discipline} Discipline.\n${r[2]}`, keyboard([[["🏆 All rewards", "z_rew"], HOME]]));
  }
  return { p, c, news };
}

function gainText(b, a) {
  const xp = a.total - b.total, coins = a.coins - b.coins;
  if (xp <= 0) return `Level ${a.level}. ${num(a.left)} XP to level ${a.level + 1}.`;
  return `<b>+${num(xp)} XP</b>${coins > 0 ? `, +${num(coins)} coins` : ""}. ${num(a.left)} XP to level ${a.level + 1}.`;
}

// ---------- menu ----------

async function sendMenu(env, id, card) {
  const p = await loadPlayer(env, id), c = calc(p);
  const now = await getJSON(env, `${id}:chnow`, null);
  const text = `<b>Level ${c.level}</b>, ${num(c.left)} XP to level ${c.level + 1}\n${num(c.coins)} coins`;
  if (!card) return send(env, id, text, { reply_markup: keyboard(MAIN_MENU) });
  const q = menuQuests(p, c, now);
  if (await sendCard(env, id, menuCard(p, c, q), 1000, text, keyboard(MAIN_MENU), { tries: 1, noText: true })) return;
  return send(env, id, `${text}\n\n<b>Today's quests</b>\n${q.map((x) => `${x[3] ? "✅" : "▫️"} ${esc(x[0])} (${x[2]})`).join("\n")}`, { reply_markup: keyboard(MAIN_MENU) });
}

function menuQuests(p, c, now) {
  const t = today();
  const info = dayInfo(p.days[t]);
  const did = info?.type === "gym", ran = !!c.runs[t];
  const m = did ? info.muscles || [] : questFor(p).muscles;
  const x2 = boosted(p, t);
  const xp = (50 + 15 * Math.min(3, m.length)) * (x2 ? 2 : 1) + 25;
  const wk = c.weeks[monday(t)] || 0;
  const ch = p.chlog.find((x) => x.date === t && x.ok);
  const wait = now && now.date === t;
  return [
    [m.join(" and ") || "Any workout", did ? "Done today" : ran ? "You ran today. This one is extra" : x2 ? "Double XP today" : "Today's workout", `+${xp} XP`, did],
    ["Train 3 days this week", `${Math.min(3, wk)} of 3 done`, "+100 XP", wk >= 3],
    ["Sudden challenge", !chalOn(p) ? "Turned off" : ch ? `${ch.n} ${EXERCISES[ch.ex]?.n || ""}, done` : wait ? `${now.n} ${EXERCISES[now.ex].n} is waiting for you` : "Comes at a random time", "+40 XP", !!ch],
  ];
}

const chalOn = (p) => p.s.challenges !== false && feature(p, "chal");

// ---------- player buttons ----------

async function player(env, id, msgId, data) {
  const a = data.slice(2);
  const p = await loadPlayer(env, id), c = calc(p);
  const back = (t, d) => keyboard([[[t, d], HOME]]);
  const edit = (text, kb) => tg(env, "editMessageText", { chat_id: id, message_id: msgId, text, parse_mode: "HTML", reply_markup: kb });

  if (a === "more") return send(env, id, "<b>More</b>", { reply_markup: keyboard(MORE_MENU) });

  if (a === "quest") {
    if (dayInfo(p.days[today()])?.type === "gym") return send(env, id, "You already trained today. Recover well, or log a lift or a run.", { reply_markup: keyboard([[["🏋️ Log a lift", "g_lift"], ["🏃 Log a run", "z_run"]], [HOME]]) });
    const q = questFor(p).muscles;
    if (!q.length) return startPicker(env, id, today());
    const place = lastPlace(p);
    return send(env, id, `<b>Today's quest: ${esc(q.join(" and "))}</b>\nTrain, then tap Done.${place ? ` I'll log it at ${esc(place)}.` : ""}`, {
      reply_markup: keyboard([[["✅ Done, log it", "z_qdone"]], [["I trained something else", "g_today"]], [["🔄 Another quest", "z_qswap"], ["🏃 I ran instead", "z_run"]], [HOME]]),
    });
  }
  if (a === "qdone") {
    if (dayInfo(p.days[today()])?.type === "gym") return send(env, id, "Today is already logged.", { reply_markup: back("💎 My status", "z_status") });
    await tg(env, "editMessageReplyMarkup", { chat_id: id, message_id: msgId, reply_markup: { inline_keyboard: [] } });
    return finishDay(env, id, { date: today(), muscles: questFor(p).muscles }, lastPlace(p));
  }
  if (a === "qswap") {
    p.game.swap = { date: today(), n: (p.game.swap?.date === today() ? p.game.swap.n : 0) + 1 };
    await saveGame(env, id, p.game);
    return player(env, id, msgId, "z_quest");
  }

  if (a === "status") {
    const kb = [[["✨ Change my crystal", "z_mix"], ["🏆 Rewards", "z_rew"]], [HOME]];
    if (c.points) kb.unshift([[`⬆️ Spend ${plural(c.points, "point")}`, "z_pts"]]);
    return sendCard(env, id, statusCard(p, c), statusHeight(c), statusText(p, c), keyboard(kb));
  }
  if (a === "pts" || a.startsWith("pt_")) {
    if (a.startsWith("pt_")) {
      const [, k, n] = a.split("_");
      const stat = STATS[+k], add = Math.min(+n || 0, c.points);
      if (stat && +k > 0 && add > 0) {
        p.game.pts = { ...(p.game.pts || {}), [stat]: (p.game.pts?.[stat] || 0) + add };
        await saveGame(env, id, p.game);
      }
    }
    const d = calc(p);
    const text = `<b>${plural(d.points, "point")} to spend</b>\nDiscipline ${d.stats.Discipline} (you can only earn this one)\n${STATS.slice(1).map((k) => `${k} ${d.stats[k]}`).join("\n")}`;
    const kb = keyboard([...(d.points ? STATS.slice(1).map((k, i) => [[`${k} +1`, `z_pt_${i + 1}_1`], ["+5", `z_pt_${i + 1}_5`]]) : []), [["💎 My status", "z_status"], HOME]]);
    return a === "pts" ? send(env, id, text, { reply_markup: kb }) : edit(text, kb);
  }

  if (a === "run") {
    if (!feature(p, "run")) return send(env, id, "Run tracking is off for you right now.", { reply_markup: back("Menu", "g_menu") });
    await env.GYM.put(`${id}:awaiting`, "run");
    const last = p.runs[p.runs.length - 1];
    return send(env, id, `Send the distance and the time:\n<code>5 28</code> (5 km in 28 minutes)\n\nFor a treadmill, bike or other cardio, send just the time: <code>30 min</code>${last ? `\n\nLast time: ${runText(last)} on ${prettyDate(last.date)}.` : ""}\nOr send /cancel.`);
  }
  if (a === "rundel") {
    const r = p.runs.pop();
    if (!r) return send(env, id, "No runs to remove.", { reply_markup: keyboard([[HOME]]) });
    await env.GYM.put(`${id}:runs`, JSON.stringify(p.runs));
    return send(env, id, `Removed: ${runText(r)} on ${prettyDate(r.date)}.`, { reply_markup: keyboard([[HOME]]) });
  }

  if (a === "rew") {
    const month = today().slice(0, 7), d = c.stats.Discipline;
    const next = REWARDS.find((r) => d < r[0]);
    const text = `<b>Discipline ${d}</b>\n${REWARDS.map((r) => `${d >= r[0] ? "✅" : "▫️"} ${r[0]}: <b>${r[1]}</b>. ${r[2]}`).join("\n")}\n\n${next ? `${next[0] - d} more to ${next[1]}. ` : "You have them all. "}You earn Discipline by training, finishing 3 days a week and doing challenges.`;
    const kb = [[HOME]];
    if (d >= 75 && p.game.dbl !== month && !boosted(p, today())) kb.unshift([["✨ Use this month's double XP today", "z_dbl"]]);
    return send(env, id, text, { reply_markup: keyboard(kb) });
  }
  if (a === "dbl") {
    const month = today().slice(0, 7);
    if (c.stats.Discipline < 75 || p.game.dbl === month) return send(env, id, "You already used it this month.", { reply_markup: back("🏆 Rewards", "z_rew") });
    p.game.dbl = month;
    p.game.boosts = [...(p.game.boosts || []), { from: today(), to: today() }];
    await saveGame(env, id, p.game);
    await afterXP(env, id);
    return send(env, id, "Double XP is on until midnight. Make it count.", { reply_markup: back("⚔️ Quest", "z_quest") });
  }

  if (/^(shop|cols|types|buy|wear|col|type|mix|see|shield|bshield|goal|gset|gclaim|send|sendto)(_|$)/.test(a)) return shop(env, id, msgId, a, p, c);
  if (a === "ch" || a.startsWith("c")) return challenge(env, id, msgId, a, p, c);

  if (a === "ask") {
    await env.GYM.put(`${id}:awaiting`, "question");
    return send(env, id, "Write your question. It goes to Perfecto. Or send /cancel.");
  }
  return sendMenu(env, id);
}

function lastPlace(p) {
  for (const d of Object.keys(p.days).sort().reverse()) { const x = dayInfo(p.days[d]).place; if (x) return x; }
  return "";
}

function statusText(p, c) {
  const month = c.gym.filter((d) => d.startsWith(today().slice(0, 7))).length;
  return `<b>Level ${c.level}</b>, ${num(c.total)} XP. ${num(c.left)} XP to level ${c.level + 1}.\n${STATS.map((k) => `${k} ${c.stats[k]}`).join(", ")}\n${MONTHS[+today().slice(5, 7) - 1]}: ${month} of ${p.s.goal} workouts. ${num(c.coins)} coins.`;
}

// ---------- runs ----------

const runText = (r) => (r.km ? `${r.km} km in ${fmtMinutes(Math.round(r.min))}` : `${fmtMinutes(Math.round(r.min))} of cardio`);

// "run 5 28", "5km 28min", "run 5.2 31:20", "30 min"
function parseRun(text) {
  const t = text.trim().toLowerCase().replace(/,/g, ".").replace(/^(run|running|jog|cardio|yugurish|бег)\b\s*/i, "");
  let m = t.match(/^(\d+(?:\.\d+)?)\s*(?:km|км)?\s*(?:in\s+|\s)\s*(\d+)(?::(\d{2}))?\s*(?:min|m|мин|minutes)?$/) || t.match(/^(\d+(?:\.\d+)?)\s*(?:km|км)\s*(\d+)(?::(\d{2}))?\s*(?:min|m|мин|minutes)?$/);
  if (m) return { km: +m[1], min: +m[2] + (m[3] ? +m[3] / 60 : 0) };
  m = t.match(/^(\d+)\s*(?:min|m|мин|minutes)$/);
  return m ? { km: 0, min: +m[1] } : null;
}

async function logRun(env, id, r) {
  if (!r) return send(env, id, "I didn't get that. Send it like <code>5 28</code> (km, minutes) or <code>30 min</code>. Or /cancel.");
  if (r.min < 5 || r.min > 600 || r.km > 100) return send(env, id, "That doesn't look right. The time goes in minutes, from 5 to 600. Try again, or /cancel.");
  if (r.km && r.min / r.km < 2.5) return send(env, id, `${r.km} km in ${Math.round(r.min)} minutes is faster than the world record. Check the numbers and send it again, or /cancel.`);
  const p = await loadPlayer(env, id);
  if (!feature(p, "run")) return send(env, id, "Run tracking is off for you right now.", { reply_markup: keyboard([[HOME]]) });
  const b = calc(p);
  const best = Math.max(0, ...p.runs.map((x) => x.km));
  const runs = [...p.runs, { date: today(), km: Math.round(r.km * 100) / 100, min: Math.round(r.min * 10) / 10 }].slice(-1000);
  await env.GYM.put(`${id}:runs`, JSON.stringify(runs));
  await env.GYM.delete(`${id}:awaiting`);
  const a = calc({ ...p, runs });
  const pace = r.km ? r.min / r.km : 0;
  const month = runs.filter((x) => x.date.startsWith(today().slice(0, 7))).reduce((n, x) => n + x.km, 0);
  await send(env, id, `Saved: ${runText(runs[runs.length - 1])}${pace ? `, ${Math.floor(pace)}:${String(Math.round((pace % 1) * 60) % 60).padStart(2, "0")} per km` : ""}.${r.km > best && best ? "\n<b>Your longest run so far!</b>" : ""}\n${gainText(b, a)}${month ? `\nThis month: ${Math.round(month * 10) / 10} km.` : ""}`, { reply_markup: keyboard([[["💎 My status", "z_status"], ["Undo", "z_rundel"]], [HOME]]) });
  await afterXP(env, id, { runs });
}


// ---------- shop, crystal types and colours, own reward ----------

async function shop(env, id, msgId, a, p, c) {
  const [cmd, x, y] = a.split("_");
  const back = keyboard([[["🛒 Shop", "z_shop"], HOME]]);
  const edit = (text, kb) => tg(env, "editMessageText", { chat_id: id, message_id: msgId, text, parse_mode: "HTML", reply_markup: kb });
  const spend = async (n, what) => { addBuy(p, what, n); await saveGame(env, id, p.game); };
  const poor = (n) => { const k = Math.ceil((n - c.coins) / 100); return send(env, id, `You need ${num(n - c.coins)} more coins. That's ${plural(k, "workout")}.`, { reply_markup: back }); };
  const isShop = !/^(mix|see|type|wear|col|types)$/.test(cmd);
  if (isShop && !feature(p, "shop")) return send(env, id, "The shop is closed for you right now.", { reply_markup: keyboard([[HOME]]) });

  if (cmd === "shop") {
    const g = p.game.reward;
    return sendCard(env, id, shopCard(p, c), 1240, `<b>Shop</b>\nYou have <b>${num(c.coins)} coins</b>.\n\n💎 Crystal colours: from ${num(Math.min(...Object.values(COLOURS).filter((k) => k.p).map((k) => k.p)))}\n🛡️ Streak shield: ${PRICE.shield}. Covers one empty week, one a month\n⚡ Send a friend a challenge: ${hasMaker(p, c) ? "free for you" : PRICE.challenge}\n🎯 ${g ? `${esc(g.name)}: ${num(Math.min(c.coins, g.price))} of ${num(g.price)}` : "My own reward: you choose what it is"}\n\nA workout or run pays 100, a challenge pays 50. XP and levels are never for sale.`, keyboard([[["💎 Colours", "z_cols"], ["✨ Mix a look", "z_mix"]], [["🛡️ Streak shield", "z_shield"], ["⚡ Send a challenge", "z_send"]], [["🎯 My own reward", "z_goal"]], [HOME]]));
  }

  if (cmd === "cols") {
    const keys = Object.keys(COLOURS), rows = [];
    for (let i = 0; i < keys.length; i += 3) rows.push(keys.slice(i, i + 3).map((k) => [`${owns(p, k) ? "✓ " : ""}${COLOURS[k].n}`, `z_col_${k}`]));
    rows.push([["💎 Types", "z_types"], ["🛒 Shop", "z_shop"]], [HOME]);
    const text = `<b>Colours</b>\nYou have ${num(c.coins)} coins. Tap one to try it on your crystal.\n\n${[...new Set(keys.map((k) => COLOURS[k].p))].filter(Boolean).sort((q, w) => q - w).map((n) => `${num(n)}: ${keys.filter((k) => COLOURS[k].p === n).map((k) => COLOURS[k].n + (COLOURS[k].lv ? ` (level ${COLOURS[k].lv})` : "")).join(", ")}`).join("\n")}`;
    return sendCard(env, id, coloursCard(p, c), 1205, text, keyboard(rows));
  }
  if (cmd === "types") {
    const text = `<b>Crystal types</b>\n${Object.keys(TYPES).map((t) => `${typeOpen(p, c, t) ? "✅" : "▫️"} ${TYPES[t].n}: level ${TYPES[t].lv}`).join("\n")}`;
    const open = Object.keys(TYPES).filter((t) => typeOpen(p, c, t)), rows = [];
    for (let i = 0; i < open.length; i += 3) rows.push(open.slice(i, i + 3).map((t) => [`Wear ${TYPES[t].n}`, `z_type_${t}`]));
    rows.push([["✨ Mix a look", "z_mix"], ["🎨 Colours", "z_cols"]], [HOME]);
    return sendCard(env, id, typesCard(p, c), 1150, text, keyboard(rows));
  }

  // Mix a look: pick with arrows (text only, so it is quick), then draw it once.
  if (cmd === "mix" || cmd === "col") {
    const me = look(p, c);
    const kind = cmd === "mix" && TYPES[x] ? x : me.kind, col = cmd === "col" && COLOURS[x] ? x : COLOURS[y] ? y : me.col;
    if (cmd === "col") return shop(env, id, msgId, `see_${kind}_${col}`, p, c);
    const T = Object.keys(TYPES), C = Object.keys(COLOURS);
    const go = (L, v, d) => L[(L.indexOf(v) + d + L.length) % L.length];
    const need = [!typeOpen(p, c, kind) && `${TYPES[kind].n} opens at level ${TYPES[kind].lv}`, !owns(p, col) && `${COLOURS[col].n} costs ${num(COLOURS[col].p)} coins`].filter(Boolean);
    const text = `<b>${COLOURS[col].n} ${TYPES[kind].n}</b>\n${need.length ? need.join("\n") : "You can wear this now."}`;
    const kb = keyboard([
      [["⬅️", `z_mix_${go(T, kind, -1)}_${col}`], [`Type: ${TYPES[kind].n}`, "z_types"], ["➡️", `z_mix_${go(T, kind, 1)}_${col}`]],
      [["⬅️", `z_mix_${kind}_${go(C, col, -1)}`], [`Colour: ${COLOURS[col].n}`, "z_cols"], ["➡️", `z_mix_${kind}_${go(C, col, 1)}`]],
      [["👀 See it on me", `z_see_${kind}_${col}`]], [HOME],
    ]);
    return x ? edit(text, kb) : send(env, id, text, { reply_markup: kb });
  }
  if (cmd === "see" && TYPES[x] && COLOURS[y]) {
    const can = typeOpen(p, c, x), have = owns(p, y), lv = colourLevel(p, c, y);
    const rows = [];
    if (can && have) rows.push([["✨ Wear it", `z_wear_${x}_${y}`]]);
    else if (!have && feature(p, "shop")) rows.push([[`💎 Buy ${COLOURS[y].n} for ${num(COLOURS[y].p)}`, `z_buy_${x}_${y}`]]);
    rows.push([["Mix a look", `z_mix`], ["🎨 Colours", "z_cols"]], [HOME]);
    const text = `<b>${COLOURS[y].n} ${TYPES[x].n}</b> with your stats.\n${[!can && `${TYPES[x].n} opens at level ${TYPES[x].lv}. You're at ${c.level}.`, !have && `${COLOURS[y].n}: ${num(COLOURS[y].p)} coins. You have ${num(c.coins)}.`, !have && !lv && `It also needs level ${COLOURS[y].lv}.`].filter(Boolean).join("\n") || "You can wear it now."}`;
    return sendCard(env, id, tryCard(p, c, x, y), 1130, text, keyboard(rows));
  }
  if (cmd === "buy" && COLOURS[y]) {
    if (owns(p, y)) return send(env, id, `${COLOURS[y].n} is already yours.`, { reply_markup: keyboard([[["✨ Wear it", `z_wear_${x}_${y}`], HOME]]) });
    if (!colourLevel(p, c, y)) return send(env, id, `${COLOURS[y].n} opens at level ${COLOURS[y].lv}. You're at level ${c.level}.`, { reply_markup: back });
    if (c.coins < COLOURS[y].p) return poor(COLOURS[y].p);
    p.game.colours = [...(p.game.colours || []), y];
    p.game.colour = y;
    if (TYPES[x] && typeOpen(p, c, x)) p.game.type = x;
    await spend(COLOURS[y].p, `col:${y}`);
    return send(env, id, `<b>${COLOURS[y].n} is yours</b>, and you're wearing it.\n${num(c.coins - COLOURS[y].p)} coins left.`, { reply_markup: keyboard([[["💎 My status", "z_status"], HOME]]) });
  }
  if (cmd === "wear" || cmd === "type") {
    if (!TYPES[x] || !typeOpen(p, c, x)) return send(env, id, `That type opens at level ${TYPES[x]?.lv || "?"}.`, { reply_markup: back });
    if (cmd === "wear" && !owns(p, y)) return send(env, id, "You don't have that colour yet.", { reply_markup: back });
    p.game.type = x;
    if (cmd === "wear") p.game.colour = y;
    await saveGame(env, id, p.game);
    return send(env, id, `You're wearing <b>${COLOURS[look(p, c).col].n} ${TYPES[x].n}</b> now.`, { reply_markup: keyboard([[["💎 My status", "z_status"], HOME]]) });
  }

  if (cmd === "shield") {
    const month = today().slice(0, 7);
    if (p.game.shieldBought === month) return send(env, id, `You already bought a shield this month. You have ${plural(shields(p, c), "shield")}.`, { reply_markup: back });
    return send(env, id, `<b>Streak shield, ${PRICE.shield} coins</b>\nIt covers one empty week, so your weekly streak survives. You have ${plural(shields(p, c), "shield")} and ${num(c.coins)} coins.`, { reply_markup: keyboard([[[`🛡️ Buy for ${PRICE.shield}`, "z_bshield"]], [["🛒 Shop", "z_shop"], HOME]]) });
  }
  if (cmd === "bshield") {
    const month = today().slice(0, 7);
    if (p.game.shieldBought === month) return send(env, id, "One shield a month. You have this month's already.", { reply_markup: back });
    if (c.coins < PRICE.shield) return poor(PRICE.shield);
    p.game.shieldBought = month;
    p.game.shields = (p.game.shields || 0) + 1;
    await spend(PRICE.shield, "shield");
    return send(env, id, `Shield bought. You have ${plural(shields(p, c), "shield")} now.`, { reply_markup: back });
  }

  // A real reward the person picks and buys for themselves.
  if (cmd === "goal") {
    const g = p.game.reward;
    if (!g) return send(env, id, "<b>My own reward</b>\nPick something real you want, like new gloves or a massage, and a price in coins. When you have enough coins, you go and buy it for yourself.", { reply_markup: keyboard([[["🎯 Choose my reward", "z_gset"]], [["🛒 Shop", "z_shop"], HOME]]) });
    const ready = c.coins >= g.price;
    const left = Math.ceil((g.price - c.coins) / 100);
    return sendCard(env, id, ownCard(g, c), 1010, `<b>${esc(g.name)}</b>: ${num(Math.min(c.coins, g.price))} of ${num(g.price)} coins.\n${ready ? "You did it. Go and buy it, then tap the button." : `About ${plural(left, "workout")} left.`}`, keyboard([...(ready ? [[["🎉 I bought it", "z_gclaim"]]] : []), [["Change reward", "z_gset"], ["🛒 Shop", "z_shop"]], [HOME]]));
  }
  if (cmd === "gset") {
    await env.GYM.put(`${id}:awaiting`, "reward");
    return send(env, id, "Send the reward and its price in coins, for example <code>New lifting gloves 3000</code>.\nOne workout is 100 coins, so 3,000 is about 30 workouts. Or send /cancel.");
  }
  if (cmd === "gclaim") {
    const g = p.game.reward;
    if (!g || c.coins < g.price) return send(env, id, "Not enough coins yet.", { reply_markup: back });
    p.game.rewardsDone = [...(p.game.rewardsDone || []), { ...g, date: today() }];
    delete p.game.reward;
    await spend(g.price, "reward");
    return send(env, id, `<b>${esc(g.name)}</b>. You earned it, every coin of it. Enjoy!`, { reply_markup: keyboard([[["🎯 Choose the next one", "z_gset"], HOME]]) });
  }

  // Send a friend a sudden challenge.
  if (cmd === "send") {
    const friends = await getJSON(env, `${id}:friends`, []);
    if (!friends.length) return send(env, id, "Add a friend first in Friends.", { reply_markup: keyboard([[["👥 Friends", "g_friends"], HOME]]) });
    const rows = [];
    for (const f of friends) rows.push([[((await env.GYM.get(`${f}:name`)) || "Friend").slice(0, 40), `z_sendto_${f}`]]);
    rows.push([["🛒 Shop", "z_shop"], HOME]);
    return send(env, id, `Who gets a sudden challenge? ${hasMaker(p, c) ? "It's free for you." : `It costs ${PRICE.challenge} coins.`}`, { reply_markup: keyboard(rows) });
  }
  if (cmd === "sendto") {
    const f = parseInt(x, 10), friends = await getJSON(env, `${id}:friends`, []);
    if (!friends.includes(f)) return send(env, id, "You're not friends with them.", { reply_markup: back });
    const cost = hasMaker(p, c) ? 0 : PRICE.challenge;
    if (c.coins < cost) return poor(cost);
    const o = await loadPlayer(env, f);
    const busy = await getJSON(env, `${f}:chnow`, null);
    if (!chalOn(o) || isPausedPlayer(o) || onBreak(o.game)) return send(env, id, `${esc(o.name)} doesn't want challenges right now. You keep your coins.`, { reply_markup: back });
    if ((busy && busy.date === today()) || o.chlog.filter((q) => q.date === today()).length > 1) return send(env, id, `${esc(o.name)} already has a challenge today. You keep your coins.`, { reply_markup: back });
    if (cost) await spend(cost, "challenge");
    await sendChallenge(env, o, calc(o), { from: p.name });
    return send(env, id, `Sent to ${esc(o.name)}.`, { reply_markup: back });
  }
  return sendMenu(env, id);
}

// ---------- sudden challenges ----------

const exerciseOf = (date) => Object.keys(EXERCISES)[hash("ex" + date) % 5];
const tierOf = (level) => (level < 3 ? 0 : level < 8 ? 1 : level < 15 ? 2 : 3);
// Same half hour for everyone, 5 days of 7. null = no challenge that day.
const slotOf = (date, from = 10, to = 20) => (hash("day" + date) % 7 < 5 ? from * 2 + (hash("slot" + date) % Math.max(1, (to - from) * 2 + 1)) : null);
// Faster than this can't be real. "limit" is the admin's number of seconds (10 to start with).
const minSeconds = (ex, n, limit) => (EXERCISES[ex].hold ? n - 2 : Math.max(limit, Math.round(n * EXERCISES[ex].sec * (limit / 10))));
const exText = (x) => `${x.n} ${EXERCISES[x.ex].n}`;

async function sendChallenge(env, p, c, { ex = exerciseOf(today()), n, from = "" } = {}) {
  const reps = n || EXERCISES[ex].tiers[tierOf(c.level)];
  const now = { date: today(), ex, n: reps, sent: Date.now(), acc: 0, from, mode: isCounted(p) ? "count" : "" };
  await env.GYM.put(`${p.id}:chnow`, JSON.stringify(now));
  return showChallenge(env, p.id, now);
}

function showChallenge(env, id, now) {
  const half = EXERCISES[now.ex].hold ? Math.round(now.n / 2) : Math.max(5, Math.round(now.n / 10) * 5);
  const kb = [[["⚡ Accept", `z_cacc_${now.date}_${now.ex}_${now.n}`]], [["Not now", "z_cno"]]];
  if (half < now.n) kb[1].unshift([`Make it ${half}`, `z_chalf_${now.date}_${now.ex}_${half}`]);
  return sendCard(env, id, challengeCard(now, 0, now.n), 990, `<b>Sudden challenge: ${exText(now)}</b>${now.from ? `\nFrom ${esc(now.from)}` : ""}\n+40 XP for Discipline, +50 coins. If it's a bad time, skip it. You lose nothing.`, keyboard(kb));
}

async function challenge(env, id, msgId, a, p, c) {
  let now = await getJSON(env, `${id}:chnow`, null);
  if (now && now.date !== today()) { await env.GYM.delete(`${id}:chnow`); now = null; }
  const back = keyboard([[["💎 My status", "z_status"], HOME]]);
  const clear = () => tg(env, "editMessageReplyMarkup", { chat_id: id, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  const save = () => env.GYM.put(`${id}:chnow`, JSON.stringify(now));

  if (a === "ch") {
    if (now) return now.acc ? startedChallenge(env, id, now) : showChallenge(env, id, now);
    if (!feature(p, "chal")) return send(env, id, "Challenges are off for you right now.", { reply_markup: back });
    if (p.chlog.some((x) => x.date === today())) return send(env, id, "You had today's challenge already. The next one comes another day.", { reply_markup: back });
    return sendChallenge(env, p, c);
  }
  // The button knows its own challenge, so it works even if storage hasn't caught up yet.
  const own = a.match(/^(cacc|chalf)_(\d{4}-\d\d-\d\d)_([a-z]+)_(\d+)$/);
  if (own) {
    const [, act, date, ex, n] = own;
    a = act;
    if (date !== today() || !EXERCISES[ex]) now = null;
    else if (!now && !p.chlog.some((q) => q.date === date && (q.ok || q.skip || q.wait))) now = { date, ex, n: +n, sent: Date.now(), acc: 0, from: "", mode: isCounted(p) ? "count" : "" };
    else if (now && act === "chalf" && +n < now.n) now.n = +n;
    if (act === "chalf") a = "cacc";
  }
  if (!now) return send(env, id, "That challenge is over. The next one comes at a random time.", { reply_markup: back });

  if (a === "cno") {
    await clear();
    await env.GYM.delete(`${id}:chnow`);
    await logChallenge(env, p, { ...now, ok: false, skip: true });
    return send(env, id, "No problem. The next one comes another day.", { reply_markup: keyboard([[HOME]]) });
  }
  if (a === "cacc" || a === "credo") {
    now.acc = Date.now(); now.tap = now.acc; now.done = 0;
    if (a === "credo") now.mode = "count";
    await clear();
    await save();
    return startedChallenge(env, id, now);
  }
  if (!now.acc) return showChallenge(env, id, now);

  const limit = +(await env.GYM.get("admin:limit")) || 10;
  const sec = Math.round((Date.now() - now.acc) / 1000);

  if (a === "cfive") {
    // Counting: each 5 needs a few seconds.
    if (Date.now() - now.tap < 5 * EXERCISES[now.ex].sec * 1000) return send(env, id, "That was very quick. Finish the 5 first, then tap.");
    now.tap = Date.now(); now.done = (now.done || 0) + 5;
    if (now.done < now.n) {
      await save();
      return tg(env, "editMessageText", { chat_id: id, message_id: msgId, text: countText(now), parse_mode: "HTML", reply_markup: countKeyboard(now) });
    }
    return winChallenge(env, p, now, sec, msgId);
  }
  if (a === "cdone") {
    if (EXERCISES[now.ex].hold && sec < now.n - 2) {
      const left = now.n - sec;
      if (sec < limit) await logFast(env, p, now, sec);
      return send(env, id, `Only ${sec} seconds so far. Hold on for ${left} more, then tap Done.`, { reply_markup: keyboard([[["✅ Done", "z_cdone"], ["Stop here", "z_cno"]]]) });
    }
    if (sec < minSeconds(now.ex, now.n, limit)) {
      await clear();
      now.sec = sec;
      await save();
      await logFast(env, p, now, sec);
      return send(env, id, `<b>${exText(now)} in ${plural(sec, "second")}?</b>\nThat's faster than anyone can do them. What happened?`, { reply_markup: keyboard([[["💪 Not yet, let's do them now", "z_credo"]], [["I did them first", "z_cfirst"], ["Skip this one", "z_cno"]]]) });
    }
    return winChallenge(env, p, now, sec, msgId);
  }
  if (a === "cfirst") {
    await clear();
    const month = addDays(today(), -30);
    const before = p.chlog.filter((x) => x.fast && x.date >= month && x.date !== today()).length;
    if (before < 2) return winChallenge(env, p, now, now.sec || sec, msgId);
    await env.GYM.delete(`${id}:chnow`);
    await logChallenge(env, p, { ...now, ok: false, wait: true, fast: true, sec: now.sec || sec });
    return send(env, id, "Okay. This happened a few times, so Perfecto will take a look before you get the XP and coins.", { reply_markup: keyboard([[HOME]]) });
  }
  return sendMenu(env, id);
}

const countText = (now) => `<b>${now.done || 0} of ${now.n}</b> ${EXERCISES[now.ex].n}\n${"🟩".repeat((now.done || 0) / 5)}${"⬜".repeat(Math.ceil((now.n - (now.done || 0)) / 5))}\nPut the phone on the floor and tap after every 5.`;
const countKeyboard = (now) => keyboard([[["➕ 5 more done", "z_cfive"]], [["Stop here", "z_cno"]]]);

function startedChallenge(env, id, now) {
  if (now.mode === "count" && !EXERCISES[now.ex].hold) return send(env, id, countText(now), { reply_markup: countKeyboard(now) });
  return send(env, id, `Go! <b>${exText(now)}</b>.\nTap Done when you finish.`, { reply_markup: keyboard([[["✅ Done", "z_cdone"]], [["Stop here", "z_cno"]]]) });
}

async function logChallenge(env, p, x) {
  const e = { date: x.date, ex: x.ex, n: x.n, sec: x.sec || 0, ok: !!x.ok };
  for (const k of ["fast", "wait", "skip", "from"]) if (x[k]) e[k] = x[k];
  // A "waiting for Perfecto" answer replaces the fast one from the same day.
  p.chlog = [...p.chlog.filter((q) => !(x.wait && q.date === x.date && q.fast)), e].slice(-300);
  await env.GYM.put(`${p.id}:chlog`, JSON.stringify(p.chlog));
}
// Remember a too-fast answer straight away, also if the person then does it properly.
async function logFast(env, p, now, sec) {
  if (p.chlog.some((q) => q.date === now.date && q.fast)) return;
  p.chlog = [...p.chlog, { date: now.date, ex: now.ex, n: now.n, sec, ok: false, fast: true }].slice(-300);
  await env.GYM.put(`${p.id}:chlog`, JSON.stringify(p.chlog));
}

async function winChallenge(env, p, now, sec, msgId) {
  const b = calc(p);
  await env.GYM.delete(`${p.id}:chnow`);
  await tg(env, "editMessageReplyMarkup", { chat_id: p.id, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  await logChallenge(env, p, { ...now, sec, ok: true, fast: false });
  const a = calc(p);
  await send(env, p.id, `<b>${exText(now)}, done!</b>\n${gainText(b, a)}\nDiscipline ${a.stats.Discipline}${a.stats.Discipline > b.stats.Discipline ? ` (+${a.stats.Discipline - b.stats.Discipline})` : ""}`, { reply_markup: keyboard([[["💎 My status", "z_status"], HOME]]) });
  await afterXP(env, p.id, { chlog: p.chlog });
}

// Every 30 minutes from the cron: is this today's moment?
async function suddenRound(env, chats, t) {
  const date = today(), slot = t.getUTCHours() * 2 + (t.getUTCMinutes() >= 30 ? 1 : 0);
  if (slotOf(date) === null) return;
  for (const id of chats) {
    try {
      const s = await getSettings(env, id);
      if (s.challenges === false || slotOf(date, s.chFrom, s.chTo) !== slot) continue;
      const p = await loadPlayer(env, id);
      if (p.isNew || isPausedPlayer(p) || onBreak(p.game) || !chalOn(p) || p.chlog.some((x) => x.date === date)) continue;
      const busy = await getJSON(env, `${id}:chnow`, null);
      if (busy && busy.date === date) continue;
      await sendChallenge(env, p, calc(p));
    } catch (e) { console.log("sudden", id, e && e.stack); }
  }
}

// ---------- text answers for the new features ----------

async function gameAnswer(env, id, what, msg) {
  const text = (msg.text || "").trim();
  if (what.startsWith("adm:")) return adminAnswer(env, id, what.slice(4), text);
  if (!text) return send(env, id, "Send it as text, or /cancel.");
  if (what === "run") return logRun(env, id, parseRun(text));
  if (what === "reward") {
    const m = text.match(/^(.{2,60}?)[\s,:]+(\d[\d ,.]*)$/);
    const price = m ? parseInt(m[2].replace(/\D/g, ""), 10) : 0;
    if (!m || price < 100 || price > 100000) return send(env, id, "Send the name and then the price, for example <code>New lifting gloves 3000</code>. The price goes from 100 to 100,000.");
    const p = await loadPlayer(env, id);
    p.game.reward = { name: m[1].trim().slice(0, 40), price };
    await saveGame(env, id, p.game);
    await env.GYM.delete(`${id}:awaiting`);
    return shop(env, id, 0, "goal", p, calc(p));
  }
  if (what === "question") {
    await env.GYM.delete(`${id}:awaiting`);
    const owner = await ownerId(env), name = (await env.GYM.get(`${id}:name`)) || "Someone";
    if (owner) await send(env, owner, `<b>Question from ${esc(name)}</b>\n${esc(text.slice(0, 1000))}`, { reply_markup: keyboard([[["💬 Answer", `y_write_${id}`]]]) });
    return send(env, id, "Sent. You'll get the answer here.", { reply_markup: keyboard([[HOME]]) });
  }
}


// ---------- admin panel (only the owner's Telegram account) ----------

async function ownerId(env) {
  if (env.ADMIN_ID) return parseInt(env.ADMIN_ID, 10);
  return JSON.parse((await env.GYM.get("chats")) || "[]")[0] || 0;
}
const isAdmin = async (env, id) => (await ownerId(env)) === id;

async function adminLog(env, text) {
  const log = await getJSON(env, "admin:log", []);
  log.push({ t: new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " "), x: text });
  await env.GYM.put("admin:log", JSON.stringify(log.slice(-200)));
}

// Everyone, with the groups they belong to.
async function roster(env) {
  const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
  const from7 = addDays(today(), -6), from30 = addDays(today(), -29);
  return Promise.all(chats.map(async (id) => {
    const p = await loadPlayer(env, id), c = calc(p);
    const last = c.active[c.active.length - 1] || "";
    const n7 = c.active.filter((d) => d >= from7).length;
    const fast = p.chlog.filter((x) => x.fast && x.date >= from30);
    return { p, c, id, name: p.name, last, n7, fast, active: n7 > 0, grind: n7 >= 4, rest: onBreak(p.game), stopped: !!last && n7 === 0 && !onBreak(p.game), never: !last && !p.prev, wait: p.chlog.some((x) => x.wait) };
  }));
}
const GROUPS = {
  all: ["Everyone", () => true], active: ["Active", (r) => r.active], grind: ["Grinding", (r) => r.grind],
  stopped: ["Stopped", (r) => r.stopped], fast: ["Too fast", (r) => r.fast.length > 0],
};

// A lift that is far above the person's own best is probably a typing mistake.
function oddLifts(p) {
  const best = p.seeded ? { bench: HISTORY.prs.bench.kg } : {}, out = [];
  p.lifts.forEach((l, i) => {
    const b = best[l.name];
    if (l.date >= addDays(today(), -14) && (l.kg > 300 || (b && l.kg > b * 1.6 && l.kg - b > 30))) out.push({ ...l, i });
    else if (!b || l.kg > b) best[l.name] = l.kg;
  });
  return out;
}

const agoWord = (d) => { if (!d) return "never"; const n = daysBetween(d, today()); return n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`; };
const ADMIN_HOME = ["🛠 Admin", "y_home"];

async function admin(env, id, msgId, data) {
  if (!(await isAdmin(env, id))) return sendMenu(env, id);
  const [cmd, x, y] = data.slice(2).split("_");
  const kbHome = keyboard([[ADMIN_HOME, HOME]]);
  const edit = (text, kb) => tg(env, "editMessageText", { chat_id: id, message_id: msgId, text, parse_mode: "HTML", reply_markup: kb });
  const uid = parseInt(x, 10);

  if (cmd === "home") {
    const R = await roster(env);
    const n = (g) => R.filter(GROUPS[g][1]).length;
    const odd = R.filter((r) => oddLifts(r.p).length), wait = R.filter((r) => r.wait), fresh = R.filter((r) => r.p.isNew);
    const w = monday(today()), dow = daysBetween(w, today());
    const count = (a, b) => R.reduce((s, r) => s + r.c.active.filter((d) => d >= a && d <= b).length, 0);
    const wk = count(w, today()), pw = count(addDays(w, -7), addDays(w, dow - 7));
    const needs = [
      wait.length && [`${plural(wait.length, "answer")} to check`, wait.map((r) => r.name).join(", "), "✅ Check answers", "y_fast"],
      n("fast") && [`${n("fast") === 1 ? "1 person answers" : `${n("fast")} people answer`} too fast`, R.filter(GROUPS.fast[1]).map((r) => r.name).join(", "), null],
      n("stopped") && [`${n("stopped") === 1 ? "1 person" : `${n("stopped")} people`} stopped training`, "No workout for 7 days or more", `🎁 Bring back ${n("stopped")}`, "y_back"],
      odd.length && [`${plural(odd.length, "lift")} to check`, `${odd.map((r) => r.name).join(", ")}: maybe a typing mistake`, "🔍 Check lifts", "y_odd"],
      fresh.length && [`${fresh.length === 1 ? "1 person hasn't" : `${fresh.length} people haven't`} seen the new version`, "Tell them their progress is safe", "📣 Tell them", "y_ann"],
    ].filter(Boolean);
    const rows = needs.filter((q) => q[2]).map((q) => [[q[2], q[3]]]);
    rows.push([[`👥 All ${R.length}`, "y_list_all"], [`🟢 Active ${n("active")}`, "y_list_active"]], [[`🔥 Grinding ${n("grind")}`, "y_list_grind"], [`⏱ Too fast ${n("fast")}`, "y_fast"]],
      [["⚡ Send a challenge", "y_ch"], ["📣 Message everyone", "y_msg"]], [["🎁 Gift to a group", "y_gg"], ["📜 What I changed", "y_log"]], [HOME]);
    const text = `<b>Admin</b>\nTotal ${R.length}. Active ${n("active")}. Grinding ${n("grind")}. Too fast ${n("fast")}.\n${plural(wk, "workout")} this week, ${pw} by this day last week.${needs.length ? `\n\n<b>Needs you</b>\n${needs.map((q) => `${esc(q[0])}`).join("\n")}` : ""}`;
    const card = adminCard(R, { total: R.length, active: n("active"), grind: n("grind"), fast: n("fast"), wk, pw, needs });
    return sendCard(env, id, card.html, card.h, text, keyboard(rows));
  }

  if (cmd === "list") {
    const [title, test] = GROUPS[x] || GROUPS.all;
    const R = (await roster(env)).filter(test).sort((a, b) => b.n7 - a.n7 || b.c.total - a.c.total);
    const page = parseInt(y || "0", 10), part = R.slice(page * 20, page * 20 + 20);
    const rows = part.map((r) => [[`${r.name}: level ${r.c.level}, ${r.active ? `${r.n7} in 7 days` : `last ${agoWord(r.last)}`}`.slice(0, 60), `y_u_${r.id}`]]);
    if (R.length > page * 20 + 20) rows.push([["Next 20", `y_list_${x}_${page + 1}`]]);
    if (R.length) rows.push([[`🎁 Gift to all ${R.length}`, `y_gift_${x}`]]);
    rows.push([ADMIN_HOME]);
    const rule = { all: "Everyone who joined.", active: "Trained in the last 7 days.", grind: "4 or more training days in the last 7 days.", stopped: "Trained before, but not in the last 7 days.", fast: "Answered a challenge too fast in the last 30 days." }[x] || "";
    return send(env, id, `<b>${title}: ${R.length}</b>\n${rule}${R.length ? "\nTap a person." : ""}`, { reply_markup: keyboard(rows) });
  }

  if (cmd === "u") {
    const R = (await roster(env)).find((r) => r.id === uid);
    if (!R) return send(env, id, "I can't find that person.", { reply_markup: kbHome });
    const me = uid === id;
    const kb = [[["🎁 Give a gift", `y_gift_${uid}`], ["🎛 Functions", `y_fn_${uid}`]], [["💬 Write", `y_write_${uid}`], ["✏️ Fix a log", `y_fix_${uid}`]], [[`🔢 Counting: ${isCounted(R.p) ? "on" : "off"}`, `y_count_${uid}`], [isPausedPlayer(R.p) ? "▶️ Unpause" : "⏸ Pause account", `y_pause_${uid}`]], [["👥 Members", "y_list_all"], ADMIN_HOME]];
    if (me) kb.splice(1, 2);
    const ok = R.p.chlog.filter((q) => q.ok).length;
    const text = `<b>${esc(R.name)}</b>${isPausedPlayer(R.p) ? " (paused)" : ""}\nLevel ${R.c.level}, ${num(R.c.coins)} coins, Discipline ${R.c.stats.Discipline}.\nLast training: ${agoWord(R.last)}. ${plural(R.n7, "day")} in the last 7.\nChallenges done: ${ok}. Too fast in 30 days: ${R.fast.length}.${R.p.s.challenges === false ? "\nTurned sudden challenges off." : ""}`;
    return sendCard(env, id, memberCard(R), 870, text, keyboard(kb));
  }

  if (cmd === "fast") {
    const R = (await roster(env)).filter((r) => r.fast.length || r.wait).sort((a, b) => b.fast.length - a.fast.length);
    const limit = +(await env.GYM.get("admin:limit")) || 10;
    const rows = [];
    for (const r of R.slice(0, 12)) {
      const w = r.p.chlog.find((q) => q.wait);
      rows.push([[r.name.slice(0, 30), `y_u_${r.id}`], w ? ["✅ Trust", `y_trust_${r.id}`] : [`🔢 Counting ${isCounted(r.p) ? "on" : "off"}`, `y_count_${r.id}`]]);
    }
    rows.push([[`⏱ Limit: ${limit} seconds`, "y_limit"]], [ADMIN_HOME]);
    const line = (r) => { const q = r.fast[r.fast.length - 1]; const n = r.fast.length; return `<b>${esc(r.name)}</b>: ${exText(q)} in ${q.sec} sec. ${n === 1 ? "First time. Maybe they did them before tapping." : n < 4 ? `${n} times in 30 days. Keep an eye on it.` : `${n} times in 30 days. Probably not doing them.`}`; };
    const text = R.length ? `<b>Too fast: ${R.length}</b>\n${R.slice(0, 12).filter((r) => r.fast.length).map(line).join("\n")}\n\nWith counting on, the person taps after every 5, so it's hard to fake.` : `<b>Nobody answered too fast</b>\nI check every challenge. For 20 push-ups the limit is ${limit} seconds, and longer challenges get more.`;
    return send(env, id, text, { reply_markup: keyboard(rows) });
  }
  if (cmd === "limit") {
    const L = [5, 10, 15, 20], now = +(await env.GYM.get("admin:limit")) || 10;
    await env.GYM.put("admin:limit", String(L[(L.indexOf(now) + 1) % L.length]));
    return admin(env, id, msgId, "y_fast");
  }
  if (cmd === "count" || cmd === "pause") {
    if (cmd === "pause" && uid === id) return send(env, id, "That's you.", { reply_markup: kbHome });
    const p = await loadPlayer(env, uid), on = cmd === "count" ? !isCounted(p) : !isPausedPlayer(p);
    await actSwitch(env, uid, cmd === "count" ? "countMode" : "paused", on);
    return send(env, id, cmd === "count" ? `Counting is ${on ? "on" : "off"} for ${esc(p.name)}.` : on ? `${esc(p.name)} is paused. The bot won't message them or take new logs. Their progress is kept.` : `${esc(p.name)} is back.`, { reply_markup: keyboard([[["Back", `y_u_${uid}`], ADMIN_HOME]]) });
  }
  if (cmd === "trust") {
    const ok = await actTrust(env, uid);
    return send(env, id, ok ? "Done. They got the XP and coins." : "Nothing is waiting for them.", { reply_markup: keyboard([[["⏱ Too fast", "y_fast"], ADMIN_HOME]]) });
  }

  if (cmd === "odd") {
    const R = (await roster(env)).filter((r) => oddLifts(r.p).length), rows = [], lines = [];
    for (const r of R.slice(0, 10)) for (const l of oddLifts(r.p).slice(0, 3)) {
      lines.push(`<b>${esc(r.name)}</b>: ${esc(l.name)} ${l.kg} kg x ${l.reps}, ${prettyDate(l.date)}`);
      rows.push([[`Remove ${r.name}: ${l.name} ${l.kg}`.slice(0, 55), `y_rmlift_${r.id}_${l.i}`]]);
    }
    rows.push([ADMIN_HOME]);
    return send(env, id, lines.length ? `<b>These lifts look like typing mistakes</b>\n${lines.join("\n")}\n\nAsk the person if you're not sure.` : "No odd lifts.", { reply_markup: keyboard(rows) });
  }
  if (cmd === "rmlift") {
    const ok = await actRemoveLift(env, id, uid, +y);
    return send(env, id, ok ? "Removed." : "That lift changed. Open the list again.", { reply_markup: keyboard([[ok ? ["↩️ Undo", "y_undo"] : ["🔍 Check lifts", "y_odd"], ADMIN_HOME]]) });
  }
  if (cmd === "fix") {
    const p = await loadPlayer(env, uid);
    const days = Object.keys(p.days).sort().reverse().slice(0, 8), rows = [];
    for (let i = 0; i < days.length; i += 2) rows.push(days.slice(i, i + 2).map((d) => [`Remove ${prettyDate(d)}${dayInfo(p.days[d]).type === "rest" ? " (rest)" : ""}`, `y_rmday_${uid}_${d}`]));
    rows.push([["Back", `y_u_${uid}`], ADMIN_HOME]);
    return send(env, id, days.length ? `Which day of ${esc(p.name)} is wrong? They get a message about it, and you can undo it.` : `${esc(p.name)} has no days logged.`, { reply_markup: keyboard(rows) });
  }
  if (cmd === "rmday") {
    const ok = await actRemoveDay(env, id, uid, y);
    return send(env, id, ok ? `Removed ${prettyDate(y)}.` : "That day isn't logged.", { reply_markup: keyboard([[...(ok ? [["↩️ Undo", "y_undo"]] : []), ["Back", `y_u_${uid}`]], [ADMIN_HOME]]) });
  }
  if (cmd === "undo") return send(env, id, (await actUndo(env, id)) ? "It's back." : "Nothing to undo.", { reply_markup: kbHome });

  // ----- gifts -----
  if (cmd === "gg") {
    const R = await roster(env);
    const rows = ["all", "active", "grind", "stopped"].map((g) => [[`${GROUPS[g][0]}: ${R.filter(GROUPS[g][1]).length}`, `y_gift_${g}`]]);
    rows.push([ADMIN_HOME]);
    return send(env, id, "Who gets the gift?", { reply_markup: keyboard(rows) });
  }
  if (cmd === "gift") {
    await env.GYM.put("admin:gift", JSON.stringify({ to: x }));
    return send(env, id, `<b>What do you want to give ${esc(await giftWho(env, x))}?</b>\nGifts skip the price and the level needed.`, {
      reply_markup: keyboard([[["🪙 Coins", "y_gk_coins"], ["💎 Crystal colour", "y_gk_col"]], [["🔷 Crystal type", "y_gk_type"], ["🛡 Streak shield", "y_gv_shield_1"]], [["✨ Double XP", "y_gk_boost"], ["🌟 Gold core", "y_gv_core_1"]], [["🏷 Special title", "y_gk_title"]], [ADMIN_HOME]]),
    });
  }
  if (cmd === "gk") {
    const grid = (items) => { const r = []; for (let i = 0; i < items.length; i += 3) r.push(items.slice(i, i + 3)); r.push([ADMIN_HOME]); return keyboard(r); };
    if (x === "coins") return send(env, id, "How many coins?", { reply_markup: grid([...[100, 500, 1500, 3000, 5000].map((n) => [num(n), `y_gv_coins_${n}`]), ["Another number", "y_gk_amount"]]) });
    if (x === "col") return send(env, id, "Which colour?", { reply_markup: grid(Object.keys(COLOURS).filter((k) => k !== "emerald").map((k) => [COLOURS[k].n, `y_gv_col_${k}`])) });
    if (x === "type") return send(env, id, "Which type?", { reply_markup: grid(Object.keys(TYPES).filter((k) => k !== "rough").map((k) => [TYPES[k].n, `y_gv_type_${k}`])) });
    if (x === "boost") return send(env, id, "Double XP for how long, starting today?", { reply_markup: grid([1, 3, 7, 14, 30].map((n) => [plural(n, "day"), `y_gv_boost_${n}`])) });
    await env.GYM.put(`${id}:awaiting`, x === "title" ? "adm:title" : "adm:amount");
    return send(env, id, x === "title" ? "Send the title, for example <code>Leg Day Boss</code>. It shows on their status. Or /cancel." : "Send the number of coins, from 1 to 100,000. Or /cancel.");
  }
  if (cmd === "gv") {
    const g = await getJSON(env, "admin:gift", {});
    g.k = x; g.v = y;
    return confirmGift(env, id, g);
  }
  if (cmd === "gnote") {
    await env.GYM.put(`${id}:awaiting`, "adm:note");
    return send(env, id, "Send the note that goes with the gift. Or /cancel.");
  }
  if (cmd === "gsend") {
    const g = await getJSON(env, "admin:gift", null);
    if (!g || !g.k) return send(env, id, "That gift was already sent.", { reply_markup: kbHome });
    await env.GYM.delete("admin:gift");
    const ids = await giftIds(env, g.to);
    let n = 0;
    for (const u of ids) try { await giveGift(env, u, g); n++; } catch (e) { console.log("gift", u, e && e.stack); }
    await adminLog(env, `gift to ${await giftWho(env, g.to)}: ${giftName(g)}`);
    return send(env, id, `Sent: <b>${esc(giftName(g))}</b> to ${n === 1 ? esc(await giftWho(env, g.to)) : `${n} people`}.`, { reply_markup: /^\d+$/.test(g.to) ? keyboard([[["Back", `y_u_${g.to}`], ADMIN_HOME]]) : kbHome });
  }
  if (cmd === "back") {
    const n = (await giftIds(env, "stopped")).length;
    if (!n) return send(env, id, "Nobody stopped. Nice.", { reply_markup: kbHome });
    return confirmGift(env, id, { to: "stopped", k: "boost", v: "7", note: "We miss you at training. Come back this week!" });
  }

  // ----- functions -----
  if (["fn", "ft", "fd", "fr"].includes(cmd)) {
    await ensureGame(env, uid);
    const p = await loadPlayer(env, uid), D = DURATIONS;
    let di = +(await env.GYM.get("admin:dur") ?? 1);
    let told = "";
    if (cmd === "fd") { di = (di + 1) % D.length; await env.GYM.put("admin:dur", String(di)); }
    if (cmd === "fr") await actReset(env, uid);
    if (cmd === "ft" && FEATURES[y]) {
      const on = y === "boost" ? !boosted(p, today()) : !feature(p, y);
      const until = await actFeature(env, id, uid, y, on, D[di][0]);
      told = `\n\n${on ? "✅" : "⬜"} ${FEATURES[y][0]} is ${on ? "on" : "off"}${until ? ` until ${prettyDate(until)}` : ""}.`;
    }
    p.adm = await getJSON(env, `${uid}:adm`, {});
    const isOn = (k) => (k === "boost" ? boosted(p, today()) : feature(p, k));
    const btn = (k) => {
      if (k === "chal" && p.s.challenges === false) return ["🔕 Challenges (off by them)", `y_fn_${uid}`];
      const f = k === "boost" ? [...(p.adm.boosts || []), ...(p.game.boosts || [])].filter((b) => b.to >= today()).pop() : flagOf(p, k);
      const till = k === "boost" ? f?.to : f?.until;
      return [`${isOn(k) ? "✅" : "⬜"} ${FEATURES[k][0]}${till && till >= today() && till < "9999" ? ` (to ${prettyDate(till)})` : ""}`, `y_ft_${uid}_${k}`];
    };
    const kb = keyboard([[[`⏳ Changes last: ${D[di][1]}`, `y_fd_${uid}`]], [btn("run"), btn("shop")], [btn("chal")], [btn("boost"), btn("core")], [btn("maker"), btn("types")], [btn("rare")], [["↩️ Back to normal", `y_fr_${uid}`]], [["Back", `y_u_${uid}`], ADMIN_HOME]]);
    const text = `<b>${esc(p.name)}'s functions</b>\nTap one to turn it on or off, only for this person.${told}`;
    return cmd === "fn" ? send(env, id, text, { reply_markup: kb }) : edit(text, kb);
  }

  // ----- messages and challenges -----
  if (cmd === "write") {
    await env.GYM.put(`${id}:awaiting`, `adm:write:${uid}`);
    return send(env, id, `Write your message to ${esc((await env.GYM.get(`${uid}:name`)) || "them")}. It's sent as soon as you send it here. Or /cancel.`);
  }
  if (cmd === "msg") {
    await env.GYM.put(`${id}:awaiting`, "adm:all");
    return send(env, id, "Write the message for everyone. You'll see it once more before it goes out. Or /cancel.");
  }
  if (cmd === "msgsend") {
    const text = await env.GYM.get("admin:draft");
    if (!text) return send(env, id, "That message was already sent.", { reply_markup: kbHome });
    await env.GYM.delete("admin:draft");
    let n = 0;
    for (const r of await roster(env)) if (r.id !== id && !isPausedPlayer(r.p) && !r.rest && (await send(env, r.id, `<b>From Perfecto</b>\n${esc(text)}`)).ok) n++;
    await adminLog(env, `message to everyone (${n})`);
    return send(env, id, `Sent to ${n === 1 ? "1 person" : `${n} people`}.`, { reply_markup: kbHome });
  }
  if (cmd === "ch") {
    const E = Object.keys(EXERCISES);
    return send(env, id, "Which challenge do you want to send now?", { reply_markup: keyboard([...E.map((k) => [[`${EXERCISES[k].n === "second plank" ? "plank" : EXERCISES[k].n} (${EXERCISES[k].tiers[0]} to ${EXERCISES[k].tiers[3]}${EXERCISES[k].hold ? " sec" : ""})`, `y_ce_${k}`]]), [ADMIN_HOME]]) });
  }
  if ((cmd === "ce" || cmd === "cs") && EXERCISES[x]) {
    const R = await roster(env), free = [];
    for (const r of R) {
      if (r.p.isNew || isPausedPlayer(r.p) || r.rest || !chalOn(r.p) || r.p.chlog.some((q) => q.date === today())) continue;
      const b = await getJSON(env, `${r.id}:chnow`, null);
      if (!b || b.date !== today()) free.push(r);
    }
    const what = EXERCISES[x].hold ? "Plank" : EXERCISES[x].n[0].toUpperCase() + EXERCISES[x].n.slice(1);
    if (cmd === "ce") return send(env, id, `<b>Check before it goes out</b>\n${what} to ${free.length} of ${R.length}, right now.\nEach person gets a number for their level.\n\nThe others turned challenges off, already had one today, or haven't opened the new version.`, { reply_markup: keyboard([...(free.length ? [[[`✅ Send to ${free.length}`, `y_cs_${x}`]]] : []), [["Back", "y_ch"], ADMIN_HOME]]) });
    for (const r of free) await sendChallenge(env, r.p, r.c, { ex: x }).catch((e) => console.log("send", e && e.stack));
    await adminLog(env, `challenge ${what} to ${free.length}`);
    return send(env, id, `Sent to ${free.length}.`, { reply_markup: kbHome });
  }
  if (cmd === "ann") {
    const fresh = (await roster(env)).filter((r) => r.p.isNew);
    if (x !== "go") return send(env, id, `Tell ${fresh.length === 1 ? "1 person" : `${fresh.length} people`} about the new version? They'll see their level and that their old workouts count.`, { reply_markup: keyboard([[["✅ Yes, tell them", "y_ann_go"]], [ADMIN_HOME]]) });
    let n = 0;
    for (const r of fresh) { const e = await ensureGame(env, r.id); if (e && (await send(env, r.id, welcomeText(e.p, e.c), { reply_markup: keyboard(MAIN_MENU) })).ok) n++; }
    await adminLog(env, `new version message (${n})`);
    return send(env, id, `Told ${n === 1 ? "1 person" : `${n} people`}.`, { reply_markup: kbHome });
  }
  if (cmd === "log") {
    const log = await getJSON(env, "admin:log", []);
    return send(env, id, log.length ? `<b>What you changed</b>\n${log.slice(-20).reverse().map((l) => `${l.t}  ${esc(l.x)}`).join("\n")}` : "Nothing yet.", { reply_markup: kbHome });
  }
  return admin(env, id, msgId, "y_home");
}

async function giftIds(env, to) {
  if (/^\d+$/.test(to)) return [parseInt(to, 10)];
  return (await roster(env)).filter(GROUPS[to]?.[1] || (() => false)).map((r) => r.id);
}
async function giftWho(env, to) {
  if (/^\d+$/.test(to)) return (await env.GYM.get(`${to}:name`)) || "them";
  return { all: "everyone", active: "the active members", grind: "the grinding members", stopped: "the people who stopped", fast: "this group" }[to] || "them";
}
function giftName(g) {
  if (g.k === "coins") return `${num(g.v)} coins`;
  if (g.k === "col") return `${COLOURS[g.v].n} crystal`;
  if (g.k === "type") return `${TYPES[g.v].n} crystal type`;
  if (g.k === "boost") return `Double XP for ${plural(+g.v, "day")}`;
  if (g.k === "title") return `The title "${g.v}"`;
  return { shield: "Streak shield", core: "Gold core" }[g.k] || "Gift";
}
async function confirmGift(env, id, g) {
  await env.GYM.put("admin:gift", JSON.stringify(g));
  const n = (await giftIds(env, g.to)).length;
  return send(env, id, `<b>${esc(giftName(g))}</b>\nFor ${esc(await giftWho(env, g.to))}${n === 1 ? "" : ` (${n})`}\nNote: ${g.note ? esc(g.note) : "none"}`, {
    reply_markup: keyboard([[[n === 1 ? "🎁 Send" : `🎁 Send to ${n}`, "y_gsend"]], [[g.note ? "✏️ Change note" : "✏️ Add a note", "y_gnote"], ["Change gift", `y_gift_${g.to}`]], [ADMIN_HOME]]),
  });
}
// ----- what the admin can do. The chat panel and the app both use these. -----

async function saveAdm(env, uid, change) {
  const adm = await getJSON(env, `${uid}:adm`, {});
  change(adm);
  await env.GYM.put(`${uid}:adm`, JSON.stringify(adm));
  return adm;
}

async function actSwitch(env, uid, key, on) {
  await saveAdm(env, uid, (a) => { a[key] = on; });
  await adminLog(env, `${await env.GYM.get(`${uid}:name`)}: ${key === "paused" ? "pause" : "counting"} ${on ? "on" : "off"}`);
}

async function actTrust(env, uid) {
  const p = await loadPlayer(env, uid), q = [...p.chlog].reverse().find((e) => e.wait);
  if (!q) return false;
  await saveAdm(env, uid, (a) => { a.trusted = [...(a.trusted || []), q.date].slice(-60); });
  await adminLog(env, `${p.name}: trusted ${exText(q)}`);
  await send(env, uid, `Perfecto checked your challenge. <b>${exText(q)}</b> counts: +40 XP and +50 coins.`);
  await afterXP(env, uid);
  return true;
}

// days: 1, 7, 30 or 0 for forever. Returns the last day, or "".
async function actFeature(env, me, uid, key, on, days) {
  await ensureGame(env, uid);
  const p = await loadPlayer(env, uid), until = days ? addDays(today(), days - 1) : "", yesterday = addDays(today(), -1);
  await saveAdm(env, uid, (a) => {
    if (key === "boost") {
      a.boosts = (a.boosts || []).map((b) => (b.to >= today() ? { ...b, to: yesterday } : b)).filter((b) => b.from <= b.to);
      if (on) a.boosts.push({ from: today(), to: until || "9999-12-31" });
      else a.cut = today();
    } else a.flags = { ...(a.flags || {}), [key]: { on, until } };
  });
  const when = until ? ` until ${prettyDate(until)}` : "";
  await adminLog(env, `${p.name}: ${FEATURES[key][0]} ${on ? "on" : "off"}${when}`);
  if (on && uid !== me && !(key === "chal" && p.s.challenges === false)) await send(env, uid, `Perfecto turned on <b>${FEATURES[key][0]}</b> for you${when}.`, { reply_markup: keyboard([[["💎 My status", "z_status"], HOME]]) });
  return until;
}

async function actReset(env, uid) {
  const yesterday = addDays(today(), -1);
  await saveAdm(env, uid, (a) => {
    a.flags = {}; a.reset = true; a.cut = today();
    a.boosts = (a.boosts || []).map((b) => (b.to >= today() ? { ...b, to: yesterday } : b)).filter((b) => b.from <= b.to);
  });
  await adminLog(env, `${await env.GYM.get(`${uid}:name`)}: functions back to normal`);
}

async function actRemoveLift(env, me, uid, i) {
  const p = await loadPlayer(env, uid), l = p.lifts[i];
  if (!l || !oddLifts(p).some((o) => o.i === i)) return false;
  p.lifts.splice(i, 1);
  await env.GYM.put(`${uid}:lifts`, JSON.stringify(p.lifts));
  await env.GYM.put(`${uid}:prs`, JSON.stringify(bestLifts(p.lifts, p.seeded ? HISTORY.prs : {})));
  await env.GYM.put("admin:undo", JSON.stringify({ id: uid, lift: l, at: i }));
  await adminLog(env, `${p.name}: removed ${l.name} ${l.kg} kg x ${l.reps}`);
  if (uid !== me) await send(env, uid, `Perfecto removed <b>${esc(l.name)} ${l.kg} kg x ${l.reps}</b> because it looked like a typing mistake. If it was right, tell him in More > Ask a question.`);
  return true;
}

async function actRemoveDay(env, me, uid, date) {
  const p = await loadPlayer(env, uid);
  if (!p.days[date]) return false;
  await env.GYM.put("admin:undo", JSON.stringify({ id: uid, date, info: p.days[date] }));
  delete p.days[date];
  await env.GYM.put(`${uid}:days`, JSON.stringify(p.days));
  await adminLog(env, `${p.name}: removed day ${date}`);
  if (uid !== me) await send(env, uid, `Perfecto removed your workout from <b>${prettyDate(date)}</b>. If that's a mistake, tell him in More > Ask a question.`);
  return true;
}

async function actUndo(env, me) {
  const u = await getJSON(env, "admin:undo", null);
  if (!u) return false;
  const p = await loadPlayer(env, u.id);
  if (u.lift) {
    p.lifts.splice(u.at, 0, u.lift);
    await env.GYM.put(`${u.id}:lifts`, JSON.stringify(p.lifts));
    await env.GYM.put(`${u.id}:prs`, JSON.stringify(bestLifts(p.lifts, p.seeded ? HISTORY.prs : {})));
  } else if (!p.days[u.date]) { p.days[u.date] = u.info; await env.GYM.put(`${u.id}:days`, JSON.stringify(p.days)); }
  await env.GYM.delete("admin:undo");
  await adminLog(env, `${p.name}: undid the last removal`);
  if (u.id !== me) await send(env, u.id, "Perfecto put it back. Nothing changed for you.");
  return true;
}

// Save the gift first, tell the person after.
async function grantGift(env, uid, g) {
  const fresh = await ensureGame(env, uid);
  await saveAdm(env, uid, (a) => {
    const add = (k, v) => { a[k] = [...new Set([...(a[k] || []), v])]; };
    if (g.k === "coins") a.coins = (a.coins || 0) + (+g.v || 0);
    if (g.k === "col" && COLOURS[g.v]) add("colours", g.v);
    if (g.k === "type" && TYPES[g.v]) add("types", g.v);
    if (g.k === "shield") a.shields = (a.shields || 0) + 1;
    if (g.k === "boost") a.boosts = [...(a.boosts || []), { from: today(), to: addDays(today(), +g.v - 1) }];
    if (g.k === "core") a.core = true;
    if (g.k === "title") a.title = String(g.v).slice(0, 24);
    a.gifts = [...(a.gifts || []), { k: g.k, v: g.v, date: today() }].slice(-50);
  });
  return fresh;
}
async function tellGift(env, uid, g, fresh) {
  if (fresh) await send(env, uid, welcomeText(fresh.p, fresh.c), { reply_markup: keyboard(MAIN_MENU) });
  const p = await loadPlayer(env, uid), c = calc(p);
  const extra = { boost: `It runs until ${g.k === "boost" ? prettyDate(addDays(today(), +g.v - 1)) : ""}. Training counts twice.`, col: "It's yours forever.", type: "It's yours forever.", core: "Your crystal glows from the inside now." }[g.k] || "";
  const kb = [[["💎 My status", "z_status"], ["⚔️ Start a workout", "z_quest"]]];
  if (g.k === "col") kb.unshift([["✨ Wear it now", `z_wear_${look(p, c).kind}_${g.v}`]]);
  if (g.k === "type") kb.unshift([["✨ Wear it now", `z_type_${g.v}`]]);
  await sendCard(env, uid, giftCard(p, c, g), 1130, `<b>A gift from Perfecto: ${esc(giftName(g))}</b>${g.note ? `\n"${esc(g.note)}"` : ""}${extra ? `\n${extra}` : ""}`, keyboard(kb));
  if (g.k === "boost") await afterXP(env, uid);
}
async function giveGift(env, uid, g) { await tellGift(env, uid, g, await grantGift(env, uid, g)); }

async function adminAnswer(env, id, what, text) {
  if (!(await isAdmin(env, id))) {
    await env.GYM.delete(`${id}:awaiting`);
    return sendMenu(env, id);
  }
  if (!text) return send(env, id, "Send it as text, or /cancel.");
  if (what === "amount") {
    const n = parseInt(text.replace(/\D/g, ""), 10);
    if (!(n > 0 && n <= 100000)) return send(env, id, "Send a number from 1 to 100,000, or /cancel.");
    await env.GYM.delete(`${id}:awaiting`);
    return confirmGift(env, id, { ...(await getJSON(env, "admin:gift", {})), k: "coins", v: String(n) });
  }
  await env.GYM.delete(`${id}:awaiting`);
  if (what === "title") return confirmGift(env, id, { ...(await getJSON(env, "admin:gift", {})), k: "title", v: text.slice(0, 24) });
  if (what === "note") return confirmGift(env, id, { ...(await getJSON(env, "admin:gift", {})), note: text.slice(0, 200) });
  if (what === "all") {
    await env.GYM.put("admin:draft", text.slice(0, 2000));
    const n = (await roster(env)).filter((r) => r.id !== id && !isPausedPlayer(r.p)).length;
    return send(env, id, `<b>This goes to ${n === 1 ? "1 person" : `${n} people`}:</b>\n\n${esc(text.slice(0, 2000))}`, { reply_markup: keyboard([[["✅ Send", "y_msgsend"], ["✏️ Write again", "y_msg"]], [ADMIN_HOME]]) });
  }
  if (what.startsWith("write:")) {
    const uid = parseInt(what.slice(6), 10);
    const r = await send(env, uid, `<b>From Perfecto</b>\n${esc(text.slice(0, 2000))}`, { reply_markup: keyboard([[["💬 Reply", "z_ask"], HOME]]) });
    await adminLog(env, `message to ${(await env.GYM.get(`${uid}:name`)) || uid}`);
    return send(env, id, r.ok ? "Sent." : "It wasn't delivered. They may have blocked the bot.", { reply_markup: keyboard([[["Back", `y_u_${uid}`], ADMIN_HOME]]) });
  }
}


// ---------- pictures ----------

// Draws a card, or reuses the one Telegram already has. Falls back to text.
async function sendCard(env, id, html, h, caption, kb, { tries = 2, noText = false } = {}) {
  const text = () => (noText ? false : send(env, id, caption, { reply_markup: kb }));
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return text();
  const key = `fid:${await sha256(html)}`;
  const known = await env.GYM.get(key);
  if (known) {
    const r = await tg(env, "sendPhoto", { chat_id: id, photo: known, caption, parse_mode: "HTML", reply_markup: kb });
    if (r.ok) return r;
  }
  await tg(env, "sendChatAction", { chat_id: id, action: "upload_photo" });
  const png = await screenshot(env, html, 956, h, tries);
  if (!png) return text();
  const form = new FormData();
  form.append("chat_id", String(id));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (kb) form.append("reply_markup", JSON.stringify(kb));
  form.append("photo", new Blob([png], { type: "image/png" }), "card.png");
  await saved(env);
  const r = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json();
  if (!r.ok) return text();
  const file = r.result?.photo?.[r.result.photo.length - 1]?.file_id;
  if (file) await env.GYM.put(key, file, { expirationTtl: 60 * 60 * 24 * 60 });
  return r;
}

function page(h, body, css = "", gems = [], bg = "#071311") {
  return `<!doctype html><html><head><meta charset="utf-8"><link href="https://fonts.googleapis.com/css2?family=Saira+Condensed:wght@600;700;800&family=Saira+Semi+Condensed:wght@400;500;600&display=swap" rel="stylesheet"><style>
*{box-sizing:border-box;margin:0;font-style:normal}body{width:956px;height:${h}px;overflow:hidden;position:relative;background:${bg};color:#EEF7F0;font:400 32px/1.35 'Saira Semi Condensed',sans-serif}
canvas{position:absolute}.gl{filter:blur(56px) saturate(1.5);opacity:.55}.ab{position:absolute}.au{color:#F2C14E}.mu{color:#9CBBAE}
.c,h1,h2,b.k{font-family:'Saira Condensed',sans-serif}h1{font-weight:800;font-size:84px;line-height:.95}h2{font-weight:700;font-size:44px;line-height:1.1}
.bar{height:28px;display:grid;gap:5px;padding:0 6px}.bar u{background:#F2C14E;transform:skewX(-14deg)}.bar u.o{background:#23413A}
.row{display:flex;justify-content:space-between;align-items:baseline}.ln{border-top:2px solid #21463D}${css}</style></head><body>${body}${gems.length ? `<script>${CRYSTAL_JS};gems(${JSON.stringify(gems)},2600)</script>` : ""}</body></html>`;
}
const bar = (n, k) => `<div class="bar" style="grid-template-columns:repeat(${n},1fr)">${"<u></u>".repeat(k)}${'<u class="o"></u>'.repeat(n - k)}</div>`;
const fill = (n, part) => Math.max(0, Math.min(n - (part < 1 ? 1 : 0), Math.floor(n * part)));
function canvas(id, cx, cy, U, glow = true) {
  const s = Math.round(U * 2.1), st = `left:${Math.round(cx - s / 2)}px;top:${Math.round(cy - s / 2)}px;width:${s}px;height:${s}px`;
  return `${glow ? `<canvas class="gl" id="${id}g" width="200" height="200" style="${st}"></canvas>` : ""}<canvas id="${id}" width="${s}" height="${s}" style="${st}"></canvas>`;
}
const spark = (x, y, s) => `<path transform="translate(${x.toFixed(0)},${y.toFixed(0)}) scale(${s})" d="M0,-30C1,-4 4,-1 30,0C4,1 1,4 0,30C-1,4 -4,1 -30,0C-4,-1 -1,-4 0,-30Z" fill="#fff"/>`;
const coin = (s, on = true, st = "") => {
  const [a, b, c] = on ? ["#F2C14E", "#C08F22", "#FBE3A0"] : ["#17332C", "#28493F", "#28493F"];
  return `<svg width="${s}" height="${s}" viewBox="0 0 60 60" style="vertical-align:middle;${st}"><circle cx="30" cy="30" r="28" fill="${a}"/><circle cx="30" cy="30" r="21" fill="none" stroke="${b}" stroke-width="3"/><path d="M12,20A21,21 0 0 1 30,9" fill="none" stroke="${c}" stroke-width="4" stroke-linecap="round"/><circle cx="30" cy="30" r="7.5" fill="#071311" stroke="${b}" stroke-width="3"/></svg>`;
};
const crad = (v) => (100 + v * 5.3) / 360;
// Where each stat ends on the crystal, in units of its size.
function tips(kind, vals) {
  return vals.map((v, i) => {
    if (kind === "crown") {
      const t = ([0, 27, 54, -54, -27][i] * Math.PI) / 180, L = (0.42 + crad(v) * 1.08) * [1.12, 1.05, 0.78, 0.78, 1.05][i];
      return [Math.sin(t) * (0.1 + L), 0.84 - Math.cos(t) * L];
    }
    const t = ((-90 + 72 * i) * Math.PI) / 180, r = crad(v) * (kind === "star" ? 0.99 : 1);
    return [r * Math.cos(t), r * Math.sin(t)];
  });
}
// Biggest size at which the crystal still leaves room for the labels.
// grow: show a beginner's small crystal a bit bigger where its size isn't the point.
const fit = (kind, vals, U, wide, grow = false) => {
  const T = tips(kind, vals), big = grow ? Math.max(1, Math.min(1.5, 0.95 / Math.max(...T.map((t) => Math.hypot(t[0], t[1]))))) : 1;
  return Math.min(U * big, wide / Math.max(...T.map((t) => Math.abs(t[0]))));
};
const COLOUR_BG = { emerald: "#0E3B31", ruby: "#4A1220", sapphire: "#10265E", amethyst: "#3C1B5C", topaz: "#4A3510", lime: "#2B4210", rose: "#4A2234", ice: "#1C3E4A", sunset: "#4F2030", aurora: "#2C2468", night: "#23262E", diamond: "#2C3138" };

function statusHeight(c) { return c.points ? 1712 : 1565; }
function statusCard(p, c) {
  const L = look(p, c), cx = 478, cy = 600, U = fit(L.kind, L.vals, 360, 284);
  const T = tips(L.kind, L.vals).map(([x, y]) => [cx + x * U, cy + y * U]);
  const ago = addDays(today(), -30), before = calc(p, ago), some = c.active.some((d) => d > ago);
  const labs = STATS.map((k, i) => {
    const [x, y] = T[i], up = c.stats[k] - before.stats[k];
    const pos = i === 0 ? `left:${Math.max(330, Math.min(620, x)) - 150}px;top:${Math.max(118, y - 190)}px;width:300px;text-align:center`
      : i === 1 ? `left:${Math.min(x + 32, 780)}px;top:${y - 64}px` : i === 2 ? `left:${Math.min(x + 34, 740)}px;top:${Math.min(y - 10, 850)}px`
      : i === 3 ? `right:${956 - Math.max(x - 34, 210)}px;top:${Math.min(y - 10, 850)}px;text-align:right` : `right:${956 - Math.max(x - 30, 190)}px;top:${y - 62}px;text-align:right`;
    return `<div class="ab s" style="${pos}"><span>${k}</span><b class="k">${c.stats[k]}</b>${up > 0 ? `<em class="k">+${up}</em>` : ""}</div>`;
  }).join("");
  const outline = L.kind !== "crown" && some
    ? (() => { const d = "M" + tips(L.kind, shape(before.stats, Math.max(...Object.values(c.stats)))).map(([x, y]) => `${(cx + x * U).toFixed(0)},${(cy + y * U).toFixed(0)}`).join("L") + "Z";
        return `<path d="${d}" fill="none" stroke="#04140F" stroke-opacity=".6" stroke-width="9" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/>`; })() : "";
  const ym = today().slice(0, 7), month = c.gym.filter((d) => d.startsWith(ym)).length;
  const lastYm = addDays(ym + "-01", -1).slice(0, 7), title = p.adm.title || p.game.title || (c.gym.filter((d) => d.startsWith(lastYm)).length >= p.s.goal ? "Unbroken" : "");
  const best = p.seeded || p.lifts.length ? bestLifts(p.lifts, p.seeded ? HISTORY.prs : {}) : {};
  const lift = best.bench ? ["bench press", best.bench] : Object.entries(best).sort((a, b) => b[1].kg - a[1].kg)[0];
  const km = Math.round(p.runs.filter((r) => r.date.startsWith(ym)).reduce((n, r) => n + r.km, 0) * 10) / 10;
  const mid = lift ? `<small>Best ${esc(lift[0]).slice(0, 16)}</small><b class="k">${lift[1].kg} kg</b>` : `<small>Km this month</small><b class="k">${km}</b>`;
  const d = c.stats.Discipline, next = REWARDS.find((r) => d < r[0]);
  return page(statusHeight(c), `${canvas("g", cx, cy, U)}
<svg class="ab" width="956" height="1000" style="left:0;top:0">${outline}${spark(T[0][0], T[0][1], 1.2)}${spark(T[1][0], T[1][1], 0.9)}</svg>
<div class="ab" style="left:48px;top:40px"><div class="c au" style="font-weight:600;font-size:38px;line-height:1">Level</div><div class="c" style="font-weight:800;font-size:${c.level > 9 ? 220 : 270}px;line-height:.86;margin:10px 0 0 -8px">${c.level}</div></div>
<div class="ab" style="right:48px;top:40px;text-align:right"><div class="c" style="font-weight:700;font-size:54px;line-height:1">${esc(p.name).slice(0, 16)}</div><div class="au" style="font-size:30px;margin-top:8px">${esc(title)}</div></div>${labs}
${outline ? `<div class="ab mu" style="top:962px;width:100%;text-align:center;font-size:27px">White outline: you 30 days ago</div>` : ""}
<div class="ab" style="left:48px;right:48px;top:1022px"><div class="row" style="margin-bottom:18px"><h2>${num(c.total)} XP</h2><h2 class="au">${num(c.left)} XP to level ${c.level + 1}</h2></div>${bar(25, fill(25, c.into / c.need))}
<div class="ln" style="margin-top:34px;padding-top:26px"><div class="row" style="margin-bottom:20px"><h2>Discipline rewards</h2><span class="mu" style="font-size:30px">${next ? `${next[0] - d} to ${next[1]}` : "All unlocked"}</span></div>${track(d)}</div>
<div class="w"><div><small>${MONTHS[+ym.slice(5) - 1]} workouts</small><b class="k">${month}/${p.s.goal}</b></div><div>${mid}</div><div><small>Coins</small><b class="k">${num(c.coins)}</b></div></div>
${c.points ? `<div class="pts"><b class="k">${c.points}</b><p><strong class="c">${c.points === 1 ? "point" : "points"} to spend</strong>Raise any stat except Discipline. That one is earned.</p></div>` : ""}</div>`,
  `.s{white-space:nowrap}.s span{display:block;font:500 31px/1.1 'Saira Semi Condensed',sans-serif;color:#C2DDD0}.s b{font-weight:800;font-size:80px;line-height:.95}.s em{font-weight:700;font-size:38px;color:#F2C14E;margin-left:10px}
.w{display:grid;grid-template-columns:1fr 1.25fr .9fr;border-top:2px solid #21463D;border-bottom:2px solid #21463D;padding:22px 0;margin-top:20px}.w div+div{border-left:2px solid #21463D;padding-left:32px}.w small{display:block;font-size:27px;color:#9CBBAE}.w b{font-weight:700;font-size:54px;line-height:1.15}
.pts{display:flex;align-items:center;gap:26px;margin-top:28px;background:#F2C14E;color:#0A1F1A;padding:18px 30px;border-radius:14px}.pts b{font-weight:800;font-size:92px;line-height:.9}.pts p{font-size:30px;line-height:1.3}.pts strong{font-weight:700;font-size:42px;line-height:1.1;display:block}`,
  [{ id: "g", ...L }], COLOUR_BG[L.col] && L.col !== "emerald" ? `radial-gradient(circle 620px at 478px 600px,${COLOUR_BG[L.col]},#071311)` : "radial-gradient(circle 620px at 478px 600px,#0B2F29,#071311)");
}

function track(v, w = 860) {
  const x = (q) => 30 + (w - 60) * (Math.min(100, q) / 100);
  let h = `<svg width="${w}" height="112" style="display:block;overflow:visible"><path d="M${x(0)},32H${x(100)}" stroke="#23413A" stroke-width="10" stroke-linecap="round"/><path d="M${x(0)},32H${x(v)}" stroke="#F2C14E" stroke-width="10" stroke-linecap="round"/>`;
  const next = REWARDS.find((r) => v < r[0]);
  for (const r of REWARDS) {
    const q = r[0], on = v >= q, nx = next === r;
    h += `<path d="M${x(q)},4l24,28l-24,28l-24,-28Z" fill="${on ? "#F2C14E" : "#0E2520"}" stroke="${on || nx ? "#F2C14E" : "#3C6156"}" stroke-width="4"/>`;
    if (on) h += `<path d="M${x(q) - 9},33l7,8l12,-15" fill="none" stroke="#0A1F1A" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`;
    h += `<text x="${x(q) + (q === 100 ? 26 : 0)}" y="100" text-anchor="${q === 100 ? "end" : "middle"}" font-family="Saira Semi Condensed,sans-serif" font-weight="${nx ? 600 : 500}" font-size="27" fill="${nx ? "#F2C14E" : on ? "#EEF7F0" : "#9CBBAE"}">${r[1]}</text>`;
  }
  return h + "</svg>";
}

function menuCard(p, c, q) {
  const L = look(p, c), U = fit(L.kind, L.vals, 248, 218, true), hour = new Date(Date.now() + 5 * 3600 * 1000).getUTCHours();
  const hi = hour < 5 ? "Hello" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const rows = q.map((x) => `<div class="q"><svg width="44" height="52"><path d="M22,2l20,24l-20,24l-20,-24Z" fill="${x[3] ? "#F2C14E" : "none"}" stroke="#F2C14E" stroke-width="4"/>${x[3] ? '<path d="M13,27l7,8l12,-15" fill="none" stroke="#0A1F1A" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>' : ""}</svg><div><b class="k">${esc(x[0])}</b><span>${esc(x[1])}</span></div><em class="k">${x[2]}</em></div>`).join("");
  const wk = weekStreak(p, c);
  return page(1000, `${canvas("g", 716, 262, U)}<div class="ab" style="left:48px;top:46px"><div class="mu" style="font-size:32px">${hi}, ${esc(p.name).slice(0, 14)}</div>
<div style="display:flex;align-items:flex-end;gap:20px;margin-top:26px"><span class="c" style="font-weight:800;font-size:210px;line-height:.74">${c.level}</span><span class="c au" style="font-weight:600;font-size:44px;line-height:.9">Level</span></div>
<div style="width:380px;margin-top:62px">${bar(12, fill(12, c.into / c.need))}</div><div class="c au" style="font-weight:700;font-size:40px;line-height:1;margin-top:20px">${num(c.left)} XP to level ${c.level + 1}</div><div class="mu" style="font-size:29px;margin-top:14px">${wk > 1 ? `${wk} weeks in a row, ` : ""}${num(c.coins)} coins</div></div>
<div class="ab" style="left:48px;right:48px;top:530px"><h2 style="padding-bottom:14px">Today's quests</h2>${rows}</div>`,
  `.q{display:grid;grid-template-columns:44px 1fr auto;gap:26px;align-items:center;border-top:2px solid #21463D;padding:21px 0}.q b{display:block;font-weight:700;font-size:42px;line-height:1.1}.q span{font-size:28px;color:#9CBBAE}.q em{font-weight:700;font-size:42px;color:#F2C14E}`, [{ id: "g", ...L }]);
}

function levelCard(p, c, from) {
  const L = look(p, c), big = c.level > 9, U = fit(L.kind, L.vals, 225, 200, true);
  return page(485, `${canvas("g", 735, 245, U)}<div class="ab" style="left:48px;top:46px"><div class="c au" style="font-weight:700;font-size:50px;line-height:1">Level up</div>
<div style="display:flex;align-items:center;gap:26px;margin-top:34px"><span class="c" style="font-weight:800;font-size:${big ? 130 : 170}px;line-height:.76;color:#4F8674">${from}</span><svg width="60" height="60"><path d="M8,30H50M32,12L50,30L32,48" fill="none" stroke="#F2C14E" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="c" style="font-weight:800;font-size:${big ? 190 : 230}px;line-height:.76">${c.level}</span></div>
<div style="font-size:32px;margin-top:44px">${esc(p.name).slice(0, 16)}<br><span class="au">${plural(c.points, "point")} to spend</span></div></div>`, "", [{ id: "g", ...L }]);
}

function rewardCard(p, c, r) {
  const L = look(p, c), U = 380, cy = 480, T = tips(L.kind, L.vals)[0];
  const head = r[1] === "Gold core" ? "Your crystal is lit" : `${r[1]} unlocked`;
  return page(1230, `${canvas("g", 478, cy, U)}<svg class="ab" width="956" height="900" style="left:0;top:0">${spark(478 + T[0] * U, cy + T[1] * U, 1.5)}</svg>
<div class="ab" style="left:48px;top:36px"><div class="c au" style="font-weight:600;font-size:38px;line-height:1">Discipline</div><div class="c" style="font-weight:800;font-size:170px;line-height:.84;margin:12px 0 0 -5px">${c.stats.Discipline}</div></div>
<div class="ab" style="left:48px;right:48px;top:890px"><h1>${head}</h1><p style="font-size:34px;margin:18px 0 34px;color:#C2DDD0">${r[2]}</p>${track(c.stats.Discipline)}</div>`, "", [{ id: "g", ...L }]);
}

function challengeCard(now, done) {
  const parts = EXERCISES[now.ex].hold ? 20 : Math.min(30, now.n), R1 = 330, R2 = 268, R3 = 212, st = 360 / parts, gap = Math.min(1.3, st * 0.08);
  const P = (r, a) => `${(478 + r * Math.cos((a * Math.PI) / 180)).toFixed(1)},${(440 + r * Math.sin((a * Math.PI) / 180)).toFixed(1)}`;
  const K = ["#0B3B30", "#14614D", "#0F4C3D", "#1B7A5F"];
  let ring = "";
  for (let i = 0; i < parts; i++) {
    const a = -90 + i * st + gap, b = a + st - 2 * gap, m = (a + b) / 2;
    ring += `<path d="M${P(R1, a)}L${P(R1 + 10, m)}L${P(R1, b)}L${P(R2, m)}Z" fill="${K[(i * 3 + 1) % 4]}"/><path d="M${P(R1, a)}L${P(R2, m)}L${P(R3, a)}Z" fill="${K[(i * 3) % 4]}"/><path d="M${P(R1, b)}L${P(R2, m)}L${P(R3, b)}Z" fill="${K[(i * 3 + 2) % 4]}"/><path d="M${P(R3, a)}L${P(R2, m)}L${P(R3, b)}Z" fill="#2FA37D"/>`;
  }
  return page(990, `<svg class="ab" width="956" height="800" style="left:0;top:0">${ring}</svg><div class="ab" style="top:32px;width:100%;text-align:center"><h2 style="font-size:54px">Sudden challenge</h2></div>
<div class="ab c" style="top:326px;width:100%;text-align:center"><div style="font-weight:800;font-size:240px;line-height:.74">${now.n}</div><div style="font-weight:700;font-size:54px;line-height:1;margin-top:34px">${EXERCISES[now.ex].n}</div></div>
<div class="ab x" style="top:826px;left:40px;right:40px"><div><b class="k">+40</b>XP</div><div><b class="k">+50</b>coins</div><div><b class="k">0</b>lost if you skip</div></div>`,
  `body{color:#0A1F1A}.x{display:grid;grid-template-columns:1fr 1fr 1fr;font-size:31px;text-align:center}.x div+div{border-left:3px solid #C99A2C}.x b{display:block;font-weight:800;font-size:68px;line-height:1}`, [], "#F2C14E");
}

function coloursCard(p, c) {
  const L = look(p, c), K = Object.keys(COLOURS), gems = [], kind = L.kind;
  const tag = (k, s) => (owns(p, k) ? `<i style="font-size:${s}px">${L.col === k ? "Wearing" : "Yours"}</i>` : `<span class="pr k c" style="font-size:${s + 2}px">${coin(s - 6)}${num(COLOURS[k].p)}</span>`);
  const cv = (k, s) => { gems.push({ id: "c" + k, kind, col: k, vals: L.vals, gold: 0 }); return `<canvas id="c${k}" width="${s}" height="${s}" style="position:static;display:block;margin:0 auto"></canvas>`; };
  const small = K.slice(0, 8).map((k) => `<div class="tl"><div class="cl">${cv(k, 212)}</div><b class="k">${COLOURS[k].n}</b>${tag(k, 34)}</div>`).join("");
  const large = K.slice(8).map((k) => `<div class="bt"><div>${cv(k, 226)}</div><div><b class="k">${COLOURS[k].n}</b><span>${COLOURS[k].lv ? `Level ${COLOURS[k].lv}` : "Two colours"}</span>${tag(k, 38)}</div></div>`).join("");
  return page(1205, `<div style="padding:40px 26px 0"><div class="row" style="padding:0 22px"><h1>Colours</h1><div class="c" style="font-weight:700;font-size:46px">${coin(42, true, "margin:-6px 12px 0 0")}${num(c.coins)}</div></div><div class="g4">${small}</div><div class="g2">${large}</div></div>`,
  `.pr{font-weight:700;color:#EEF7F0;white-space:nowrap;display:inline-flex;align-items:center;gap:10px}i{font-family:'Saira Condensed',sans-serif;font-weight:600;color:#8FE8C0}
.g4{display:grid;grid-template-columns:repeat(4,1fr);row-gap:20px;margin-top:10px}.tl{text-align:center}.cl{height:${kind === "crown" ? 206 : 186}px}.tl b{display:block;font-weight:700;font-size:40px;line-height:1.1;margin-bottom:4px}
.g2{display:grid;grid-template-columns:1fr 1fr;margin:24px 22px 0;border-top:2px solid #21463D;padding-top:12px}.bt{display:grid;grid-template-columns:226px 1fr;align-items:center;gap:14px;height:204px}.bt b{display:block;font-weight:700;font-size:48px;line-height:1.05}.bt span:not(.pr){display:block;font-size:28px;color:#9CBBAE;margin:2px 0 6px}.bt .pr{color:#F2C14E}`, gems);
}

function typesCard(p, c) {
  const L = look(p, c), gems = [];
  const cell = (t, s) => {
    gems.push({ id: "t" + t, kind: t, col: L.col, vals: L.vals, gold: 0 });
    const on = L.kind === t, open = typeOpen(p, c, t);
    return `<div class="ty${on ? " on" : ""}"><canvas id="t${t}" width="${s}" height="${s}" style="position:static;display:block;margin:0 auto"></canvas><b class="k">${TYPES[t].n}</b><span class="c" style="color:${on ? "#F2C14E" : open ? "#8FE8C0" : "#9CBBAE"}">${on ? "Wearing now" : open ? "Yours" : `Level ${TYPES[t].lv}`}</span></div>`;
  };
  const next = Object.keys(TYPES).find((t) => !typeOpen(p, c, t));
  const from = next ? levelStart(Math.max(1, ...Object.keys(TYPES).filter((t) => TYPES[t].lv < TYPES[next].lv).map((t) => TYPES[t].lv))) : 0;
  const part = next ? (c.total - from) / (levelStart(TYPES[next].lv) - from) : 1;
  return page(1150, `<div style="padding:40px 30px 0"><div style="padding:0 18px"><h1>Crystal types</h1><p class="mu" style="font-size:33px;margin-top:12px">Built from your stats. Higher levels open new ones.</p></div>
<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:20px">${cell("rough", 250)}${cell("gem", 250)}${cell("mirror", 250)}</div><div style="display:grid;grid-template-columns:1fr 1fr">${cell("crown", 330)}${cell("star", 330)}</div>
<div class="ln" style="margin:14px 18px 0;padding-top:22px"><div class="row" style="margin-bottom:14px"><h2>Level ${c.level}</h2><h2 class="au">${next ? `${TYPES[next].n} opens at ${TYPES[next].lv}` : "All open"}</h2></div>${bar(20, next ? fill(20, part) : 20)}</div></div>`,
  `.ty{text-align:center;border-radius:20px;padding:6px 0 16px}.ty.on{box-shadow:inset 0 0 0 4px #F2C14E}.ty b{display:block;font-weight:700;font-size:46px;line-height:1.05}.ty span{font-weight:600;font-size:33px;line-height:1.2}`, gems);
}

function tryCard(p, c, kind, col) {
  const vals = shape(c.stats), cx = 478, cy = 560, U = fit(kind, vals, 350, 288), T = tips(kind, vals).map(([x, y]) => [cx + x * U, cy + y * U]);
  const labs = STATS.map((k, i) => {
    const [x, y] = T[i];
    const pos = i === 0 ? `left:${x + 34}px;top:${Math.max(150, y - 10)}px` : i === 1 ? `left:${Math.min(x + 20, 800)}px;top:${y - 70}px` : i === 2 ? `left:${Math.min(x + 20, 790)}px;top:${Math.min(y + 4, 850)}px`
      : i === 3 ? `right:${956 - Math.max(x - 20, 170)}px;top:${Math.min(y + 4, 850)}px;text-align:right` : `right:${956 - Math.max(x - 20, 150)}px;top:${y - 70}px;text-align:right`;
    return `<div class="ab s" style="${pos}"><span>${k}</span><b class="k">${c.stats[k]}</b></div>`;
  }).join("");
  return page(1130, `${canvas("g", cx, cy, U)}<svg class="ab" width="956" height="1000" style="left:0;top:0">${spark(T[0][0], T[0][1], 1.2)}</svg><div class="ab" style="left:48px;top:44px"><h1>${COLOURS[col].n}<br>${TYPES[kind].n}</h1></div>${labs}
<div class="ab" style="left:48px;right:48px;top:985px;border-top:2px solid #ffffff2a;padding-top:20px;display:grid;grid-template-columns:1fr 1fr"><div style="font-size:30px;color:#ffffffb0">${TYPES[kind].n} type<br><b class="k" style="font-weight:700;font-size:48px;line-height:1.15;color:#fff">${typeOpen(p, c, kind) ? "Open" : `Level ${TYPES[kind].lv}`}</b></div><div style="font-size:30px;color:#ffffffb0">${COLOURS[col].n} colour<br><b class="k" style="font-weight:700;font-size:48px;line-height:1.15;color:#F2C14E">${owns(p, col) ? "Yours" : `${coin(38, true, "margin:-8px 12px 0 0")}${num(COLOURS[col].p)}`}</b></div></div>`,
  `.s{white-space:nowrap}.s span{display:block;font-size:30px;line-height:1.1;color:#ffffffb8}.s b{font-weight:800;font-size:64px;line-height:1}`, [{ id: "g", kind, col, vals, gold: hasCore(p, c) ? 1 : 0 }], `radial-gradient(circle 540px at 478px 560px,${COLOUR_BG[col]},#080C12)`);
}

function ownCard(g, c) {
  const part = Math.min(1, c.coins / g.price), on = part >= 1 ? 30 : Math.floor(30 * part), left = Math.ceil((g.price - c.coins) / 100);
  return page(1010, `<div style="padding:44px 48px 0"><div class="mu" style="font-size:32px">My own reward</div><h1 style="margin:10px 0 30px;font-size:${g.name.length > 22 ? 60 : 80}px">${esc(g.name)}</h1>
<div style="display:grid;grid-template-columns:repeat(6,112px);justify-content:space-between;row-gap:18px">${Array.from({ length: 30 }, (_, i) => coin(112, i < on)).join("")}</div>
<div class="row ln" style="margin-top:30px;padding-top:22px"><div class="c" style="font-weight:800;font-size:72px;line-height:1">${num(Math.min(c.coins, g.price))} <span class="mu" style="font-weight:600;font-size:42px">of ${num(g.price)}</span></div><div class="c au" style="font-weight:700;font-size:42px">${part >= 1 ? "Go and get it" : `${plural(left, "workout")} left`}</div></div></div>`);
}

function giftCard(p, c, g) {
  const L = look(p, c);
  if (g.k === "col") L.col = g.v;
  if (g.k === "type") L.kind = g.v;
  if (g.k === "core") L.gold = 1;
  const name = giftName(g).replace(/^The title "(.*)"$/, "$1"), size = name.length > 20 ? 64 : 88;
  return page(1130, `<div class="ab" style="top:46px;width:100%;text-align:center"><div class="c" style="font-weight:600;font-size:40px;line-height:1;color:#F2C14E">A gift from Perfecto</div><h1 style="margin-top:16px;font-size:${size}px">${esc(name)}</h1></div>${canvas("g", 478, 545, fit(L.kind, L.vals, 340, 400, true))}
<div class="ab c" style="left:48px;right:48px;top:${g.note ? 905 : 960}px;text-align:center;font-weight:600;font-size:${(g.note || "").length > 90 ? 36 : 46}px;line-height:1.25">${g.note ? `“${esc(g.note)}”` : `For ${esc(p.name)}`}</div>`, "", [{ id: "g", ...L }], `radial-gradient(circle 460px at 478px 540px,${COLOUR_BG[L.col]},#0A0C12)`);
}

// ----- admin pictures: light, so they never look like the player side -----
const ADM = `body{color:#0B2A22}.sub{font-size:30px;color:#4C6A60}.l2{border-top:2px solid #C6D5CC}.n b{display:block;font-weight:700;font-size:42px;line-height:1.1}.n span{font-size:29px;color:#4C6A60}.n{padding:18px 0}`;

function adminCard(R, t) {
  const show = [...R].sort((a, b) => b.n7 - a.n7 || b.c.total - a.c.total).slice(0, 40);
  const cols = show.length <= 6 ? Math.max(3, show.length) : 8, size = show.length <= 3 ? 230 : show.length <= 6 ? 150 : 112, lines = Math.ceil(show.length / cols), named = show.length <= 6;
  const gems = show.map((r, i) => { const L = look(r.p, r.c); return { id: "w" + i, ...L, col: r.active ? L.col : "night", gold: r.grind ? 1.2 : 0 }; });
  const wall = show.map((r, i) => `<div class="cc"><canvas id="w${i}" width="${size}" height="${size}" style="position:static;display:block;margin:0 auto"></canvas>${r.fast.length ? "<i></i>" : ""}${named ? `<span>${esc(r.name).slice(0, 12)}</span>` : ""}</div>`).join("");
  const wallH = 56 + lines * (size + (named ? 44 : 4));
  const days = Array.from({ length: 14 }, (_, i) => addDays(today(), i - 13));
  const v = days.map((d) => R.filter((r) => r.c.active.includes(d)).length), top = Math.max(3, ...v), w0 = monday(today());
  const chart = days.map((d, i) => {
    const x = i * 62.8, h = Math.round((v[i] / top) * 150) || 3, now = i === 13;
    return `<rect x="${x.toFixed(0)}" y="${200 - h}" width="48" height="${h}" rx="${Math.min(8, h / 2)}" fill="${now ? "#E0A526" : d >= w0 ? "#177A5C" : "#9CC4B2"}"/><text x="${(x + 24).toFixed(0)}" y="234" text-anchor="middle" font-family="Saira Semi Condensed,sans-serif" font-size="24" fill="#4C6A60">${WEEKDAYS[new Date(d + "T00:00:00Z").getUTCDay()]}</text>${v[i] && d >= w0 ? `<text x="${(x + 24).toFixed(0)}" y="${190 - h}" text-anchor="middle" font-family="Saira Condensed,sans-serif" font-weight="700" font-size="32" fill="#0B2A22">${v[i]}</text>` : ""}`;
  }).join("");
  const ct = (n, a, b, col) => `<div><b class="k" style="color:${col}">${n}</b><strong class="c">${a}</strong><span>${b}</span></div>`;
  const diff = t.wk - t.pw, needs = t.needs.slice(0, 4);
  const h = wallH + 216 + 330 + (needs.length ? 145 + needs.length * 122 : 20);
  return { h, html: page(h, `<div style="background:#071311;height:${wallH}px;padding:28px 34px 0"><div style="display:grid;grid-template-columns:repeat(${cols},1fr)">${wall}</div></div>
<div style="padding:0 46px"><div class="ct">${ct(t.total, "Total", "everyone who joined", "#0B2A22")}${ct(t.active, "Active", "in the last 7 days", "#177A5C")}${ct(t.grind, "Grinding", "4 or more days in 7", "#A87408")}${ct(t.fast, "Too fast", "challenge done too quickly", "#B5371B")}</div>
<div class="l2" style="padding:22px 0 0"><h2>${plural(t.wk, "workout")} this week${diff > 0 ? `, ${diff} more than last` : diff < 0 ? `, ${-diff} fewer than last` : ""}</h2></div><svg width="864" height="246" style="display:block;margin-top:14px;overflow:visible">${chart}</svg>
${needs.length ? `<div style="border-top:3px solid #0B2A22;margin-top:24px;padding:22px 0 14px"><h2>Needs you</h2></div>${needs.map((q) => `<div class="n l2"><b class="k">${esc(q[0])}</b><span>${esc(q[1]).slice(0, 60)}</span></div>`).join("")}` : ""}</div>`,
  `${ADM}.cc{position:relative;height:${size + (named ? 44 : 4)}px;text-align:center}.cc span{color:#C2DDD0;font-size:28px;line-height:1}.cc i{position:absolute;right:14%;top:8px;width:24px;height:24px;border-radius:50%;background:#FF5A36}
.ct{display:grid;grid-template-columns:.85fr 1fr 1fr 1.05fr;padding:24px 0;height:216px}.ct div+div{border-left:2px solid #C6D5CC;padding-left:20px}.ct b{display:block;font-weight:800;font-size:80px;line-height:.95}.ct strong{display:block;font-weight:700;font-size:36px;line-height:1.2}.ct span{display:block;font-size:24px;line-height:1.2;color:#4C6A60}`, gems, "#EDF3EE") };
}

function memberCard(r) {
  const start = addDays(monday(today()), -21), t = today();
  let cells = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((x) => `<em>${x}</em>`).join("");
  for (let i = 0; i < 28; i++) { const d = addDays(start, i); cells += `<u class="${r.c.active.includes(d) ? "y" : d > t ? "f" : ""}${d === t ? " td" : ""}">${+d.slice(8)}</u>`; }
  const L = look(r.p, r.c), n = r.c.active.filter((d) => d >= start).length, m1 = MONTHS[+start.slice(5, 7) - 1], m2 = MONTHS[+t.slice(5, 7) - 1];
  const cold = r.stopped || r.never;
  return page(870, `<div style="padding:40px 46px 0"><div style="position:relative;height:270px"><canvas id="g" width="330" height="330" style="right:-24px;top:-30px"></canvas><h1 style="max-width:560px">${esc(r.name).slice(0, 18)}</h1><div class="sub" style="margin-top:12px">Level ${r.c.level}, ${num(r.c.coins)} coins, Discipline ${r.c.stats.Discipline}</div>
<div class="c" style="font-weight:700;font-size:44px;line-height:1.1;color:${cold ? "#A8481C" : "#177A5C"};margin-top:30px">${r.last ? `Last training ${agoWord(r.last)}` : "No training yet"}</div></div>
<div class="l2" style="padding:22px 0 14px"><h2>${m1 === m2 ? m2 : `${m1} and ${m2}`}</h2></div><div class="wk">${cells}</div>
<p class="sub" style="margin-top:24px">${plural(n, "training day")} in 4 weeks. Weights, photos and runs are private, unless a lift looks like a typing mistake.</p></div>`,
  `${ADM}.wk{display:grid;grid-template-columns:repeat(7,1fr);gap:10px}.wk u{height:62px;border-radius:10px;text-decoration:none;font:600 28px/62px 'Saira Condensed',sans-serif;text-align:center;background:#DCE7E0;color:#6D877D}.wk u.y{background:#177A5C;color:#fff}.wk u.f{background:none;color:#A9BDB3}.wk u.td{outline:4px solid #0B2A22;outline-offset:-4px}.wk em{font-size:26px;color:#4C6A60;text-align:center}`,
  [{ id: "g", ...L }], "#EDF3EE");
}

// ---------- month and year bars (Progress) ----------

async function yearText(env, id) {
  const p = await loadPlayer(env, id), c = calc(p), t = today(), ym = t.slice(0, 7), y = t.slice(0, 4);
  const line = (n, of) => { const k = Math.min(12, Math.round((12 * n) / Math.max(1, of))); return `<code>${"█".repeat(k)}${"░".repeat(12 - k)}</code> ${n} of ${of}`; };
  const km = (pre) => Math.round(p.runs.filter((r) => r.date.startsWith(pre)).reduce((n, r) => n + r.km, 0) * 10) / 10;
  const m = c.gym.filter((d) => d.startsWith(ym)).length, yr = c.gym.filter((d) => d.startsWith(y)).length;
  // Someone who started during the year gets a goal for the months they were here.
  const first = c.active.find((d) => d.startsWith(y)) || t, months = c.active.some((d) => d < `${y}-01-01`) ? 12 : 13 - +first.slice(5, 7);
  return `<b>${MONTHS[+ym.slice(5) - 1]}</b>\n${line(m, p.s.goal)} workouts${km(ym) ? `\n${km(ym)} km run` : ""}\n\n<b>${y}</b>\n${line(yr, p.s.goal * months)} workouts${km(y) ? `\n${km(y)} km run` : ""}\n\n<b>Level ${c.level}</b>\n${line(c.into, c.need)} XP\n\nWeekly streak: ${plural(weekStreak(p, c), "week")}`;
}


// ---------- month and shop pictures ----------

function monthCard(p, c, ym, { story = false } = {}) {
  const L = look(p, c), t = today(), isNow = ym === t.slice(0, 7), [y, m] = ym.split("-").map(Number);
  const n = c.gym.filter((d) => d.startsWith(ym)).length, goal = p.s.goal, full = n >= goal;
  const lead = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7, len = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const weeks = Math.ceil((lead + len) / 7), cellH = weeks === 6 ? 92 : 108;
  let cells = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((x) => `<em>${x}</em>`).join("") + "<i></i>".repeat(lead);
  let min = 0;
  const count = {};
  for (let d = 1; d <= len; d++) {
    const k = `${ym}-${String(d).padStart(2, "0")}`, info = p.days[k] ? dayInfo(p.days[k]) : null, ran = c.runs[k], gym = info?.type === "gym";
    if (gym) { min += info.minutes || 0; for (const x of info.muscles || []) count[x] = (count[x] || 0) + 1; }
    const words = gym ? (info.muscles || []).slice(0, 2).map((x) => `<span>${esc(x).slice(0, 10)}</span>`).join("") || "<span>Gym</span>" : ran ? `<span>${ran.km ? `${ran.km} km` : "Cardio"}</span>` : info ? "<span>Rest</span>" : "";
    cells += `<u class="${gym ? "y" : ran ? "r" : k > t ? "f" : ""}${k === t ? " td" : ""}"><b class="k">${d}</b>${words}</u>`;
  }
  const km = Math.round(p.runs.filter((r) => r.date.startsWith(ym)).reduce((a, r) => a + r.km, 0) * 10) / 10;
  const top = Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 4);
  const box = [
    min ? ["Time in the gym", fmtMinutes(min)] : ["Level", c.level],
    km ? ["Running", `${km} km`] : ["All workouts", c.gym.length + p.prev],
    ["Streak", plural(weekStreak(p, c), "week")],
  ];
  const segs = Math.min(goal, 31), off = story ? 130 : 0, gridTop = 490 + off, after = gridTop + 40 + weeks * (cellH + 8) + 26;
  const h = story ? 1700 : after + 250;
  const line = full ? "Goal reached. What a month!" : isNow ? `${plural(goal - n, "workout")} to your goal` : `Goal was ${goal}`;
  return { h, html: page(h, `${canvas("g", 750, 205 + off, fit(L.kind, L.vals, 185, 185, true))}
<div class="ab" style="left:48px;top:${44 + off}px"><div class="mu" style="font-size:34px">${esc(p.name).slice(0, 16)}, level ${c.level}</div><h1 style="margin-top:8px">${MONTHS[m - 1]} ${y}</h1>
<div class="c" style="font-weight:800;font-size:170px;line-height:.8;margin:34px 0 0 -4px">${n}<span class="mu" style="font-size:84px;font-weight:700">/${goal}</span></div></div>
<div class="ab" style="left:48px;right:48px;top:${372 + off}px"><div class="bar" style="grid-template-columns:repeat(${segs},1fr)">${Array.from({ length: segs }, (_, i) => `<u${i < n ? "" : ' class="o"'}></u>`).join("")}</div><div class="c au" style="font-weight:700;font-size:40px;line-height:1;margin-top:18px">${line}</div></div>
<div class="ab cal" style="left:40px;right:40px;top:${gridTop}px">${cells}</div>
<div class="ab" style="left:48px;right:48px;top:${after}px"><div class="w">${box.map((b) => `<div><small>${b[0]}</small><b class="k">${b[1]}</b></div>`).join("")}</div>
${top.length ? `<div class="c" style="font-weight:600;font-size:34px;margin-top:22px;white-space:nowrap;overflow:hidden">${top.map(([k, v]) => `${esc(k).slice(0, 12)} <span class="au">${v}</span>`).join('<span style="display:inline-block;width:34px"></span>')}</div>` : ""}</div>`,
  `.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:8px}.cal em{font-size:26px;line-height:32px;color:#9CBBAE;text-align:center}.cal u{height:${cellH}px;border-radius:12px;text-decoration:none;background:#0D231E;color:#7FA294;padding:7px 10px;overflow:hidden}.cal b{display:block;font-weight:700;font-size:32px;line-height:1}.cal span{display:block;font-size:22px;line-height:1.12;white-space:nowrap}
.cal .y{background:#1B7A5F;color:#fff}.cal .r{background:#154F6B;color:#fff}.cal .f{background:none;color:#44655A}.cal .td{outline:4px solid #F2C14E;outline-offset:-4px}
.w{display:grid;grid-template-columns:1.15fr 1fr 1fr;border-top:2px solid #21463D;border-bottom:2px solid #21463D;padding:18px 0}.w div+div{border-left:2px solid #21463D;padding-left:28px}.w small{display:block;font-size:27px;color:#9CBBAE}.w b{font-weight:700;font-size:48px;line-height:1.15;white-space:nowrap}`,
  [{ id: "g", ...L }], `radial-gradient(circle 620px at 742px ${235 + off}px,${COLOUR_BG[L.col]},#071311)`) };
}

function shopCard(p, c) {
  const L = look(p, c), left = Object.keys(COLOURS).filter((k) => !owns(p, k)), star = left[0] || L.col, gems = [{ id: "g", ...L, col: star }];
  const tiles = left.slice(1, 5).map((k) => { gems.push({ id: "s" + k, kind: L.kind, col: k, vals: L.vals, gold: 0 }); return `<div><canvas id="s${k}" width="196" height="196" style="position:static;display:block;margin:0 auto"></canvas><b class="k">${COLOURS[k].n}</b><span class="c">${coin(28)} ${num(COLOURS[k].p)}</span></div>`; }).join("");
  const miss = COLOURS[star].p - c.coins, g = p.game.reward;
  const row = (a, b, price) => `<div class="r ln"><div><b class="k">${a}</b><span>${b}</span></div><em class="k">${price}</em></div>`;
  const pr = (n) => `${coin(34)} ${num(n)}`;
  return page(1240, `${canvas("g", 706, 270, fit(L.kind, L.vals, 250, 215, true))}<div class="ab" style="left:48px;top:44px"><h1>Shop</h1><div class="c" style="font-weight:700;font-size:48px;margin-top:12px">${coin(42, true, "margin:-6px 12px 0 0")}${num(c.coins)}</div></div>
<div class="ab" style="left:48px;top:290px"><div class="c" style="font-weight:700;font-size:58px;line-height:1">${COLOURS[star].n} crystal</div>${left.length ? `<div class="c au" style="font-weight:700;font-size:42px;margin-top:10px">${pr(COLOURS[star].p)}</div><div style="font-size:31px;margin-top:6px">${miss > 0 ? `${plural(Math.ceil(miss / 100), "workout")} away` : "You can buy it now"}</div>` : `<div style="font-size:31px;margin-top:10px">You own every colour</div>`}</div>
<div class="ab tl" style="left:30px;right:30px;top:525px">${tiles}</div>
<div class="ab" style="left:48px;right:48px;top:825px">${row("Streak shield", "Covers one empty week, one a month", pr(PRICE.shield))}${row("Send a challenge", "Surprise a friend", hasMaker(p, c) ? "Free" : pr(PRICE.challenge))}${row(g ? esc(g.name).slice(0, 24) : "My own reward", g ? "Your own reward" : "Pick something real and save for it", g ? `${num(Math.min(c.coins, g.price))} of ${num(g.price)}` : "You decide")}</div>`,
  `.tl{display:grid;grid-template-columns:repeat(4,1fr);text-align:center}.tl b{display:block;font-weight:700;font-size:38px;line-height:1.1}.tl span{font-weight:700;font-size:33px;color:#C2DDD0}.r{display:flex;justify-content:space-between;align-items:center;padding:19px 0}.r b{display:block;font-weight:700;font-size:41px;line-height:1.1}.r span{font-size:28px;color:#9CBBAE}.r em{font-weight:700;font-size:42px;color:#F2C14E;white-space:nowrap}`,
  gems, `radial-gradient(circle 560px at 706px 270px,${COLOUR_BG[star]},#071311)`);
}

// ---------- buttons that stay under the message box ----------

const BAR = { "⚔️ Train": "z_quest", "💎 Status": "z_status", "📅 Month": "g_month", "🏃 Run": "z_run", "🛒 Shop": "z_shop", "🏠 Menu": "g_menu", "🛠 Admin": "y_home" };

async function bottomBar(env, id, force) {
  if (!force && (await env.GYM.get(`${id}:bar`))) return;
  await env.GYM.put(`${id}:bar`, "1");
  const T = Object.keys(BAR), rows = [T.slice(0, 3), T.slice(3, 6)];
  if (await isAdmin(env, id)) { rows.push([T[6]]); await appButton(env, id); }
  return send(env, id, "Your quick buttons are at the bottom.", { reply_markup: { keyboard: rows.map((r) => r.map((text) => ({ text }))), resize_keyboard: true, is_persistent: true } });
}


// ---------- the whole year in one picture, in the size of an Instagram Story ----------

function yearFacts(p, c, y) {
  const mine = c.gym.filter((d) => d.startsWith(y)), months = Array.from({ length: 12 }, (_, i) => mine.filter((d) => +d.slice(5, 7) === i + 1).length);
  const min = Object.entries(p.days).filter(([d]) => d.startsWith(y)).reduce((a, [, v]) => a + (dayInfo(v)?.type === "gym" ? dayInfo(v).minutes || 0 : 0), 0);
  const km = Math.round(p.runs.filter((r) => r.date.startsWith(y)).reduce((a, r) => a + r.km, 0) * 10) / 10;
  return { n: mine.length, months, min, km, best: Math.max(...months) ? months.indexOf(Math.max(...months)) : -1 };
}
function yearCard(p, c, y, bestLift) {
  const L = look(p, c), t = today(), f = yearFacts(p, c, y), nowYear = y === t.slice(0, 4), gym = new Set(c.gym);
  // Workouts from before the bot have no dates, so they are shown as a total and never as days of this year.
  const old = nowYear && p.prev > 0, big = old ? c.gym.length + p.prev : f.n;
  let grid = "";
  for (let m = 1; m <= 12; m++) {
    const ym = `${y}-${String(m).padStart(2, "0")}`, lead = (new Date(Date.UTC(+y, m - 1, 1)).getUTCDay() + 6) % 7, len = new Date(Date.UTC(+y, m, 0)).getUTCDate(), k = f.months[m - 1];
    let dots = "<i></i>".repeat(lead);
    for (let d = 1; d <= len; d++) { const x = `${ym}-${String(d).padStart(2, "0")}`; dots += `<u class="${gym.has(x) ? "y" : c.runs[x] ? "r" : x > t ? "f" : ""}"></u>`; }
    grid += `<div class="m"><div class="row c" style="font-weight:700;font-size:32px;line-height:1.15;${k ? "" : "color:#5E8073"}"><span>${MONTHS[m - 1]}</span>${k ? `<span class="au">${k}</span>` : ""}</div><div class="d">${dots}</div></div>`;
  }
  const box = [f.min ? ["Time in the gym", fmtMinutes(f.min)] : ["Level", c.level], f.km ? ["Running", `${f.km} km`] : f.best >= 0 ? ["Best month", MONTHS[f.best]] : ["Coins", c.coins], bestLift ? [bestLift.n.slice(0, 12), `${bestLift.kg} kg`] : ["Streak", plural(weekStreak(p, c), "week")]];
  return { h: 1700, html: page(1700, `${canvas("g", 742, 300, fit(L.kind, L.vals, 190, 190, true))}
<div class="ab" style="left:48px;top:150px"><div class="mu" style="font-size:34px">${esc(p.name).slice(0, 16)}, level ${c.level}</div><h1 style="margin-top:6px">${y}</h1>
<div class="c" style="font-weight:800;font-size:190px;line-height:.8;margin:34px 0 0 -4px">${big}</div><div class="c au" style="font-weight:700;font-size:42px;line-height:1.1;margin-top:20px">${old ? `workouts in total, ${f.n} on this map` : big === 1 ? "workout" : "workouts"}</div></div>
<div class="ab yr" style="left:48px;right:48px;top:572px">${grid}</div>
<div class="ab w" style="left:48px;right:48px;top:1500px">${box.map((b) => `<div><small>${esc(b[0][0].toUpperCase() + b[0].slice(1))}</small><b class="k">${esc(b[1])}</b></div>`).join("")}</div>`,
  `.yr{display:grid;grid-template-columns:repeat(3,1fr);gap:22px 40px}.d{display:grid;grid-template-columns:repeat(7,1fr);grid-template-rows:repeat(6,24px);gap:5px;margin-top:5px}.d u{border-radius:6px;background:#17332C}.d .y{background:#F2C14E}.d .r{background:#4FA9D6}.d .f{background:#0E211C}
.w{display:grid;grid-template-columns:1.1fr 1fr 1fr;border-top:2px solid #21463D;padding-top:18px}.w div+div{border-left:2px solid #21463D;padding-left:26px}.w small{display:block;font-size:27px;color:#9CBBAE}.w b{font-weight:700;font-size:46px;line-height:1.15;white-space:nowrap}`,
  [{ id: "g", ...L }], `radial-gradient(circle 640px at 742px 320px,${COLOUR_BG[L.col]},#071311)`) };
}
async function sendYear(env, id, y) {
  const p = await loadPlayer(env, id), c = calc(p), t = today();
  if (!/^20\d\d$/.test(y) || y > t.slice(0, 4)) y = t.slice(0, 4);
  const prs = Object.entries(await getJSON(env, `${id}:prs`, {})).map(([n, x]) => ({ n, kg: x.kg })).filter((x) => x.kg > 0).sort((a, b) => b.kg - a.kg);
  const f = yearFacts(p, c, y), card = yearCard(p, c, y, y === t.slice(0, 4) ? prs[0] : null);
  const caption = y === t.slice(0, 4) ? await yearText(env, id) : `<b>${y}</b>\n${plural(f.n, "workout")}${f.km ? `\n${f.km} km run` : ""}`;
  const nav = [[["📅 Month", `cal_${y === t.slice(0, 4) ? t.slice(0, 7) : `${y}-12`}`], ["🏠 Menu", "g_menu"]]];
  if (c.gym.some((d) => d < `${y}-01-01`)) nav.unshift([[`< ${+y - 1}`, `yr_${+y - 1}`]]);
  return sendCard(env, id, card.html, card.h, caption, keyboard(nav));
}


// ---------- admin app: opens inside Telegram, only for the owner ----------

async function hmac(key, text) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? new TextEncoder().encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text)));
}

// Telegram signs who opened the app. Returns their id, or 0 if the signature is wrong or older than a day.
async function appUser(env, init, whole = false) {
  const q = new URLSearchParams(init || ""), hash = q.get("hash") || "";
  q.delete("hash");
  const text = [...q.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const good = [...(await hmac(await hmac("WebAppData", env.BOT_TOKEN), text))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hash.length !== 64) return 0;
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= good.charCodeAt(i) ^ hash.charCodeAt(i);
  if (diff || Date.now() / 1000 - +q.get("auth_date") > 86400) return 0;
  try { const u = JSON.parse(q.get("user")); return whole ? (Number.isInteger(u.id) ? u : 0) : u.id || 0; } catch { return 0; }
}

// Shop prices the admin changed. Read at the start of every request.
const FIRST_PRICES = { ...Object.fromEntries(Object.keys(COLOURS).filter((k) => k !== "emerald").map((k) => [k, COLOURS[k].p])), ...PRICE };
function usePrices(saved) {
  for (const k of Object.keys(FIRST_PRICES)) {
    const n = Number.isInteger(saved[k]) && saved[k] >= 0 && saved[k] <= 100000 ? saved[k] : FIRST_PRICES[k];
    if (COLOURS[k]) COLOURS[k].p = n; else PRICE[k] = n;
  }
}
async function loadPrices(env) { usePrices(await getJSON(env, "admin:prices", {})); }

async function appData(env, me) {
  const R = await roster(env), w = monday(today()), dow = daysBetween(w, today()), from = addDays(w, -21);
  const count = (a, b) => R.reduce((s, r) => s + r.c.active.filter((d) => d >= a && d <= b).length, 0);
  const people = R.map((r) => {
    const p = r.p, L = look(p, r.c), flags = {};
    for (const k of Object.keys(FEATURES)) {
      const f = k === "boost" ? [...(p.adm.boosts || []), ...(p.game.boosts || [])].filter((b) => b.to >= today()).pop() : flagOf(p, k);
      const until = f ? (k === "boost" ? f.to : f.until) || "" : "";
      flags[k] = { on: k === "boost" ? boosted(p, today()) : feature(p, k), until: until >= today() && until < "9999" ? until : "" };
    }
    return {
      id: r.id, me: r.id === me, name: r.name, isNew: p.isNew, level: r.c.level, coins: r.c.coins, disc: r.c.stats.Discipline, look: L,
      last: r.last, n7: r.n7, active: r.active, grind: r.grind, stopped: r.stopped, done: p.chlog.filter((q) => q.ok).length,
      fast: r.fast.map((q) => ({ date: q.date, what: exText(q), sec: q.sec })), wait: p.chlog.filter((q) => q.wait).map((q) => exText(q)).pop() || "",
      odd: oddLifts(p).map((l) => ({ i: l.i, name: l.name, kg: l.kg, reps: l.reps, date: l.date })), days: r.c.active.filter((d) => d >= from), gym: r.c.gym.filter((d) => d >= from),
      rest: r.rest, paused: isPausedPlayer(p), counting: isCounted(p), chalOff: p.s.challenges === false, hadToday: p.chlog.some((q) => q.date === today()), flags,
    };
  });
  const chart = Array.from({ length: 14 }, (_, i) => addDays(today(), i - 13)).map((d) => ({ d, n: R.filter((r) => r.c.active.includes(d)).length }));
  return {
    today: today(), from, week: w, wk: count(w, today()), pw: count(addDays(w, -7), addDays(w, dow - 7)), people, chart,
    log: (await getJSON(env, "admin:log", [])).slice(-15).reverse(), undo: !!(await env.GYM.get("admin:undo")),
    evening: (await env.GYM.get("admin:evening")) !== "off", limit: +(await env.GYM.get("admin:limit")) || 10,
    colours: Object.keys(COLOURS).map((k) => ({ k, n: COLOURS[k].n, p: COLOURS[k].p, lv: COLOURS[k].lv || 0 })), price: { ...PRICE }, first: FIRST_PRICES,
    types: Object.keys(TYPES).map((k) => ({ k, n: TYPES[k].n })), features: Object.fromEntries(Object.keys(FEATURES).map((k) => [k, FEATURES[k][0]])),
    exercises: Object.keys(EXERCISES).map((k) => ({ k, n: EXERCISES[k].hold ? "plank" : EXERCISES[k].n, tiers: EXERCISES[k].tiers, hold: !!EXERCISES[k].hold })),
  };
}

const okGift = (g) => ({ coins: /^\d{1,6}$/.test(g.v) && +g.v > 0 && +g.v <= 100000, col: g.v !== "emerald" && !!COLOURS[g.v], type: !!TYPES[g.v], shield: true, core: true, boost: /^\d{1,2}$/.test(g.v) && +g.v > 0 && +g.v <= 30, title: String(g.v).trim().length > 1 })[g.k];

async function appAction(env, ctx, me, b) {
  const later = (p) => ctx.waitUntil(p.catch((e) => console.log("app", e && e.stack)));
  const R = await roster(env), who = R.find((r) => r.id === b.id);
  const need = ["feature", "reset", "count", "pause", "trust", "rmday", "rmlift", "write"].includes(b.a);
  if (need && !who) return { error: "I can't find that person." };
  const group = () => {
    if (typeof b.to === "number") return R.filter((r) => r.id === b.to);
    return GROUPS[b.to] ? R.filter(GROUPS[b.to][1]) : [];
  };
  if (b.a === "gift") {
    const g = { k: b.k, v: String(b.v ?? "1").trim(), note: String(b.note || "").trim().slice(0, 200) }, list = group();
    if (!okGift(g)) return { error: "Check the gift and try again." };
    if (!list.length) return { error: "Nobody is in that group." };
    const told = [];
    for (const r of list) told.push([r.id, await grantGift(env, r.id, g)]);
    await adminLog(env, `gift to ${list.length === 1 ? list[0].name : `${list.length} people`}: ${giftName(g)}`);
    later((async () => { for (const [id, fresh] of told) await tellGift(env, id, g, fresh).catch((e) => console.log("gift", e && e.stack)); })());
    return { say: `${giftName(g)} sent to ${list.length === 1 ? list[0].name : `${list.length} people`}` };
  }
  if (b.a === "feature") {
    if (!FEATURES[b.k] || ![0, 1, 7, 30].includes(b.days)) return { error: "Unknown function." };
    const until = await actFeature(env, me, b.id, b.k, !!b.on, b.days);
    return { say: `${FEATURES[b.k][0]} is ${b.on ? "on" : "off"} for ${who.name}${until ? ` until ${prettyDate(until)}` : ""}` };
  }
  if (b.a === "reset") { await actReset(env, b.id); return { say: `${who.name}'s functions are back to normal` }; }
  if (b.a === "count") { await actSwitch(env, b.id, "countMode", !!b.on); return { say: `Counting is ${b.on ? "on" : "off"} for ${who.name}` }; }
  if (b.a === "pause") {
    if (b.id === me) return { error: "You can't pause yourself." };
    await actSwitch(env, b.id, "paused", !!b.on);
    return { say: b.on ? `${who.name} is paused` : `${who.name} is back` };
  }
  if (b.a === "trust") return (await actTrust(env, b.id)) ? { say: `${who.name} got the XP and coins` } : { error: "Nothing is waiting for them." };
  if (b.a === "rmday") return (await actRemoveDay(env, me, b.id, String(b.date))) ? { say: `Removed ${prettyDate(b.date)}` } : { error: "That day has no workout. Runs can only be removed by the person." };
  if (b.a === "rmlift") return (await actRemoveLift(env, me, b.id, +b.i)) ? { say: "Lift removed" } : { error: "That lift changed. Open the page again." };
  if (b.a === "undo") return (await actUndo(env, me)) ? { say: "It's back" } : { error: "Nothing to undo." };
  if (b.a === "write") {
    const text = String(b.text || "").trim().slice(0, 2000);
    if (!text) return { error: "Write something first." };
    const r = await send(env, b.id, `<b>From Perfecto</b>\n${esc(text)}`, { reply_markup: keyboard([[["💬 Reply", "z_ask"], HOME]]) });
    if (!r.ok) return { error: "It wasn't delivered. They may have blocked the bot." };
    await adminLog(env, `message to ${who.name}`);
    return { say: `Sent to ${who.name}` };
  }
  if (b.a === "message") {
    const text = String(b.text || "").trim().slice(0, 2000), list = group().filter((r) => r.id !== me && !isPausedPlayer(r.p) && !r.rest);
    if (!text) return { error: "Write something first." };
    if (!list.length) return { error: "Nobody is in that group." };
    let n = 0;
    for (const r of list) if ((await send(env, r.id, `<b>From Perfecto</b>\n${esc(text)}`)).ok) n++;
    await adminLog(env, `message to ${n === 1 ? "1 person" : `${n} people`}`);
    return { say: `Sent to ${n === 1 ? "1 person" : `${n} people`}` };
  }
  if (b.a === "challenge") {
    if (!EXERCISES[b.ex]) return { error: "Pick a challenge." };
    const free = [];
    for (const r of group()) {
      if (r.p.isNew || isPausedPlayer(r.p) || r.rest || !chalOn(r.p) || r.p.chlog.some((q) => q.date === today())) continue;
      const now = await getJSON(env, `${r.id}:chnow`, null);
      if (!now || now.date !== today()) free.push(r);
    }
    if (!free.length) return { error: "Nobody can get a challenge right now." };
    later((async () => { for (const r of free) await sendChallenge(env, r.p, r.c, { ex: b.ex }).catch((e) => console.log("send", e && e.stack)); })());
    await adminLog(env, `challenge ${b.ex} to ${free.length}`);
    return { say: `Challenge sent to ${free.length === 1 ? free[0].name : `${free.length} people`}` };
  }
  if (b.a === "announce") {
    const fresh = R.filter((r) => r.p.isNew);
    let n = 0;
    for (const r of fresh) { const e = await ensureGame(env, r.id); if (e && (await send(env, r.id, welcomeText(e.p, e.c), { reply_markup: keyboard(MAIN_MENU) })).ok) n++; }
    await adminLog(env, `new version message (${n})`);
    return { say: `Told ${n === 1 ? "1 person" : `${n} people`}` };
  }
  if (b.a === "limit") {
    if (![5, 10, 15, 20].includes(b.v)) return { error: "Pick 5, 10, 15 or 20 seconds." };
    await env.GYM.put("admin:limit", String(b.v));
    return { say: `Limit is ${b.v} seconds` };
  }
  if (b.a === "evening") { await env.GYM.put("admin:evening", b.on ? "on" : "off"); return { say: `Evening message is ${b.on ? "on" : "off"}` }; }
  if (b.a === "prices") {
    const saved = await getJSON(env, "admin:prices", {});
    for (const k of Object.keys(FIRST_PRICES)) if (b.prices && k in b.prices) {
      const n = b.prices[k];
      if (!Number.isInteger(n) || n < 0 || n > 100000) return { error: "Prices go from 0 to 100,000." };
      saved[k] = n;
    }
    await env.GYM.put("admin:prices", JSON.stringify(saved));
    usePrices(saved);
    await adminLog(env, "changed shop prices");
    return { say: "Prices saved" };
  }
  return { error: "I don't know that action." };
}

async function appRequest(request, env, ctx, url) {
  if (url.pathname === "/app") {
    return new Response(APP_HTML.replace("/*CRYSTALS*/", () => CRYSTAL_JS), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
  }
  const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const me = await appUser(env, request.headers.get("x-init"));
  if (!me || !(await isAdmin(env, me))) return json({ error: "Only Perfecto can open this." }, 403);
  await loadPrices(env);
  try {
    const b = await request.json();
    const out = b.a === "home" ? {} : await appAction(env, ctx, me, b);
    await saved(env);
    return json({ ...out, data: await appData(env, me) });
  } catch (e) {
    console.log("app", e && e.stack);
    if (e && e.notSaved) return json({ error: "Couldn't save that. Try again in a few minutes." }, 503);
    return json({ error: "That didn't work. Try again." }, 500);
  }
}

// One tap from the chat: the button left of the message box opens the app.
async function appButton(env, id) {
  const base = await env.GYM.get("public_url");
  if (!base || (await env.GYM.get("admin:button")) === `${id}`) return;
  const r = await tg(env, "setChatMenuButton", { chat_id: id, menu_button: { type: "web_app", text: "Admin", web_app: { url: `${base}/app` } } });
  if (r.ok) await env.GYM.put("admin:button", `${id}`);
}
async function openApp(env, id) {
  const base = await env.GYM.get("public_url");
  if (!base) return admin(env, id, 0, "y_home");
  await appButton(env, id);
  const kb = keyboard([[["📋 Use the chat panel", "y_home"]]]);
  kb.inline_keyboard.unshift([{ text: "🛠 Open admin", web_app: { url: `${base}/app` } }]);
  return send(env, id, "<b>Admin</b>\nMembers, gifts, functions, challenges and prices are in the app.", { reply_markup: kb });
}

// 21:30: one short summary for the admin.
async function eveningNote(env) {
  const R = await roster(env); // reading everyone also repairs their main copies
  if ((await env.GYM.get("admin:evening")) === "off" || (await env.GYM.get("admin:lastnote")) === today()) return;
  const id = await ownerId(env);
  if (!id) return;
  await env.GYM.put("admin:lastnote", today());
  const names = (l) => l.slice(0, 8).map((r) => esc(r.name)).join(", ") + (l.length > 8 ? ` and ${l.length - 8} more` : "");
  const did = R.filter((r) => r.last === today()), stop = R.filter((r) => r.last === addDays(today(), -7)), fast = R.filter((r) => r.fast.some((q) => q.date === today())), wait = R.filter((r) => r.wait), odd = R.filter((r) => oddLifts(r.p).length);
  const lines = [`<b>Today</b>\n${did.length ? `Trained: ${names(did)}` : "Nobody trained today."}`];
  if (stop.length) lines.push(`No training for 7 days: ${names(stop)}`);
  if (fast.length) lines.push(`Answered too fast: ${names(fast)}`);
  if (wait.length) lines.push(`Waiting for you to check: ${names(wait)}`);
  if (odd.length) lines.push(`Lift to check: ${names(odd)}`);
  const base = await env.GYM.get("public_url");
  return send(env, id, lines.join("\n"), base ? { reply_markup: { inline_keyboard: [[{ text: "🛠 Open admin", web_app: { url: `${base}/app` } }]] } } : {});
}


// ---------- member app: every member sees and changes only their own things ----------

const plain = (x, n) => String(x ?? "").replace(/[<>\u0000-\u001f]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const isDate = (d) => /^\d{4}-\d\d-\d\d$/.test(d || "") && !isNaN(Date.parse(d));
const openDate = (d) => isDate(d) && d <= today() && d >= addDays(today(), -30); // people can fix the last 30 days
const shares = (s) => s.shareDays !== false;

async function memberData(env, id) {
  const p = await loadPlayer(env, id), c = calc(p), t = today(), ago = addDays(t, -30), before = calc(p, ago);
  const s = p.s, L = look(p, c), max = Math.max(50, ...Object.values(c.stats));
  const now = await getJSON(env, `${id}:chnow`, null), prs = await getJSON(env, `${id}:prs`, {});
  const ids = await getJSON(env, `${id}:friends`, []), ym = t.slice(0, 7);
  const friends = await Promise.all(ids.map(async (f) => {
    const o = await loadPlayer(env, f), oc = calc(o), open = shares(o.s);
    return { id: f, name: o.name, open, look: open ? look(o, oc) : { ...look(o, oc), vals: [22, 22, 22, 22, 22], gold: 0 }, level: open ? oc.level : 0, month: open ? oc.gym.filter((d) => d.startsWith(ym)).length : 0, days: open ? oc.gym.filter((d) => d.startsWith(ym)) : [],
      prs: open && o.s.sharePrs !== false ? Object.entries(await getJSON(env, `${f}:prs`, {})).map(([n, x]) => ({ n, kg: x.kg, reps: x.reps })).slice(0, 12) : [], can: chalOn(o) && !isPausedPlayer(o) && !onBreak(o.game) };
  }));
  const days = {};
  for (const d of Object.keys(p.days)) { const i = dayInfo(p.days[d]); if (i.type === "gym" || i.type === "rest") days[d] = { type: i.type, muscles: i.muscles || [], place: i.place || "", minutes: i.minutes || 0 }; }
  const first = c.active.find((d) => d.startsWith(t.slice(0, 4))) || t, months = c.active.some((d) => d < `${t.slice(0, 4)}-01-01`) ? 12 : 13 - +first.slice(5, 7);
  const log = p.chlog.filter((q) => q.date === t), q = questFor(p);
  const breakNow = (p.game.breaks || []).find((b) => b.from <= t && b.to >= t);
  return {
    me: { id, name: p.name, admin: await isAdmin(env, id) }, today: t, week: monday(t), hour: new Date(Date.now() + 5 * 3600 * 1000).getUTCHours(),
    level: c.level, total: c.total, into: c.into, need: c.need, left: c.left, coins: c.coins, points: c.points, pts: p.game.pts || {}, stats: c.stats, was: before.stats, wasVals: c.active.some((d) => d > ago) ? shape(before.stats, max) : null,
    look: L, vals: L.vals, core: hasCore(p, c), title: p.adm.title || p.game.title || "", streak: weekStreak(p, c), shields: shields(p, c), rewards: REWARDS.map((r) => ({ at: r[0], n: r[1], text: r[2] })),
    quest: { muscles: q.muscles, xp: (50 + 15 * Math.min(3, q.muscles.length)) * (boosted(p, t) ? 2 : 1) + 25, double: boosted(p, t) }, place: lastPlace(p), weekDays: c.active.filter((d) => d >= monday(t)),
    days, runs: p.runs.slice(-300).map((r, i) => ({ ...r, i: itemKey(r) })), lifts: p.lifts.slice(-60).map((l) => ({ name: l.name, kg: l.kg, reps: l.reps, date: l.date, i: itemKey(l) })), prs: Object.entries(prs).map(([n, x]) => ({ n, kg: x.kg, reps: x.reps, date: x.date })),
    goal: s.goal, year: { n: c.gym.filter((d) => d.startsWith(t.slice(0, 4))).length, of: s.goal * months }, all: c.gym.length + p.prev,
    ch: { on: chalOn(p), now: now && now.date === t ? now : null, log: log.map((x) => ({ what: exText(x), ok: x.ok, skip: !!x.skip, wait: !!x.wait })), count: isCounted(p), done: p.chlog.filter((x) => x.ok).length },
    exercises: Object.keys(EXERCISES).map((k) => ({ k, n: EXERCISES[k].hold ? "plank" : EXERCISES[k].n, hold: !!EXERCISES[k].hold, n0: EXERCISES[k].tiers[tierOf(c.level)] })), todayEx: exerciseOf(t),
    colours: Object.keys(COLOURS).map((k) => ({ k, n: COLOURS[k].n, p: COLOURS[k].p, own: owns(p, k), lv: colourLevel(p, c, k) ? 0 : COLOURS[k].lv })), types: Object.keys(TYPES).map((k) => ({ k, n: TYPES[k].n, open: typeOpen(p, c, k), lv: TYPES[k].lv })),
    shop: feature(p, "shop"), runOn: feature(p, "run"), price: { ...PRICE, challenge: hasMaker(p, c) ? 0 : PRICE.challenge }, shieldUsed: p.game.shieldBought === ym,
    dbl: c.stats.Discipline >= 75 && p.game.dbl !== ym && !boosted(p, t), reward: p.game.reward || null, rewardsDone: (p.game.rewardsDone || []).length,
    undo: (p.game.buys || []).filter((b) => b.t > Date.now() - 86400000 && (b.what === "shield" || b.what.startsWith("col:"))).map((b) => ({ id: b.id, n: b.n, what: b.what === "shield" ? "Streak shield" : `${COLOURS[b.what.slice(4)]?.n} crystal` })),
    friends, code: await myCode(env, id), muscles: [...new Set([...s.muscles, "Chest", "Back", "Shoulders", "Biceps", "Triceps", "Legs", "Abs", "Traps"])], places: s.places || [],
    set: { goal: s.goal, gymDays: s.gymDays, morning: s.morning !== false, nudges: s.nudges !== false, weekly: s.weekly !== false, challenges: s.challenges !== false, chFrom: s.chFrom ?? 10, chTo: s.chTo ?? 20, shareDays: shares(s), sharePrs: s.sharePrs !== false },
    rest: breakNow ? breakNow.to : "",
  };
}

const cleanDay = (x) => {
  if (!x) return null;
  if (x.type === "rest") return { type: "rest", muscles: [] };
  if (x.type !== "gym") return null;
  const d = { type: "gym", muscles: [...new Set((Array.isArray(x.muscles) ? x.muscles : []).map((m) => plain(m, 20)).filter(Boolean))].slice(0, 8) };
  if (plain(x.place, 30)) d.place = plain(x.place, 30);
  if (Number.isInteger(x.minutes) && x.minutes > 0 && x.minutes <= 600) d.minutes = x.minutes;
  return d;
};

// Each action answers with what happened, and where it makes sense with the exact way back ("undo").
async function memberAction(env, ctx, id, b) {
  const later = (x) => ctx.waitUntil(Promise.resolve(x).catch((e) => console.log("member", e && e.stack)));
  const p = await loadPlayer(env, id), c = calc(p), t = today(), ym = t.slice(0, 7);
  const gain = async (say, undo) => { const r = await afterXP(env, id, {}, true); const xp = r.c.total - c.total; return { say: xp > 0 ? `${say}. +${num(xp)} XP` : say, undo, news: r.news }; };

  if (b.a === "day") { // save, change or clear a day. info = null clears it.
    if (!openDate(b.date)) return { error: "You can change the last 30 days." };
    const old = p.days[b.date] ? cleanDay(dayInfo(p.days[b.date])) : null, info = cleanDay(b.info);
    const days = { ...p.days };
    if (info) days[b.date] = info; else delete days[b.date];
    await env.GYM.put(`${id}:days`, JSON.stringify(days));
    const word = b.date === t ? "Today" : prettyDate(b.date), undo = { a: "day", date: b.date, info: old, back: true };
    if (b.back) return { ...(await gain("Changed back")), say: "Changed back" };
    if (info?.type === "gym" && old?.type !== "gym") { if (b.date === t) later(afterGymDay(env, id)); return gain(b.date === t ? "Workout saved" : `Workout saved for ${word}`, undo); }
    return { say: !info ? `${word} cleared` : info.type === "rest" ? `${word} is a rest day` : `${word} changed`, undo };
  }
  if (b.a === "run") {
    if (!feature(p, "run")) return { error: "Run tracking is off for you right now." };
    const km = Math.round((+b.km || 0) * 100) / 100, min = Math.round((+b.min || 0) * 10) / 10, date = b.date || t;
    if (!openDate(date)) return { error: "You can add runs for the last 30 days." };
    if (!(min >= 5 && min <= 600) || km < 0 || km > 100) return { error: "The time goes from 5 to 600 minutes." };
    if (km && min / km < 2.5) return { error: `${km} km in ${Math.round(min)} minutes is faster than the world record. Check the numbers.` };
    const run = { date, km, min, u: Date.now().toString(36) + Math.random().toString(36).slice(2, 7) };
    await env.GYM.put(`${id}:runs`, JSON.stringify([...p.runs, run].slice(-1000)));
    return gain(b.back ? "Run is back" : "Run saved", { a: "delrun", i: run.u, back: true });
  }
  if (b.a === "delrun") {
    const r = p.runs.find((x) => itemKey(x) === b.i);
    if (!r) return { error: "That run is already gone." };
    const at = p.runs.indexOf(r);
    await env.GYM.put(`${id}:runs`, JSON.stringify(p.runs.filter((_, i) => i !== at)));
    return { say: "Run removed", undo: b.back ? undefined : { a: "run", km: r.km, min: r.min, date: r.date, back: true } };
  }
  if (b.a === "lift") {
    const raw = plain(b.name, 30).toLowerCase(), name = ALIASES[raw] || raw, kg = Math.round((+b.kg || 0) * 100) / 100, reps = Math.round(+b.reps || 0), date = b.date || t;
    if (name.length < 2 || !(kg > 0 && kg <= 500) || !(reps >= 1 && reps <= 100)) return { error: "Check the name, the kg (up to 500) and the reps (up to 100)." };
    if (!openDate(date)) return { error: "You can add lifts for the last 30 days." };
    const old = (await getJSON(env, `${id}:prs`, {}))[name], lift = { name, kg, reps, date, u: Date.now().toString(36) + Math.random().toString(36).slice(2, 7) };
    const lifts = [...p.lifts, lift].slice(-1000);
    await env.GYM.put(`${id}:lifts`, JSON.stringify(lifts));
    await env.GYM.put(`${id}:prs`, JSON.stringify(bestLifts(lifts, p.seeded ? HISTORY.prs : {})));
    if (dayInfo(p.days[date])?.type !== "gym") await env.GYM.put(`${id}:days`, JSON.stringify({ ...p.days, [date]: { type: "gym", muscles: [] } }));
    const pr = old && (kg > old.kg || (kg === old.kg && reps > old.reps));
    return gain(b.back ? "Lift is back" : pr ? `New record: ${name} ${kg} kg` : "Lift saved", { a: "dellift", i: lift.u, back: true });
  }
  if (b.a === "dellift") {
    const l = p.lifts.find((x) => itemKey(x) === b.i);
    if (!l) return { error: "That lift is already gone." };
    const at = p.lifts.indexOf(l), lifts = p.lifts.filter((_, i) => i !== at);
    await env.GYM.put(`${id}:lifts`, JSON.stringify(lifts));
    await env.GYM.put(`${id}:prs`, JSON.stringify(bestLifts(lifts, p.seeded ? HISTORY.prs : {})));
    return { say: "Lift removed", undo: b.back ? undefined : { a: "lift", name: l.name, kg: l.kg, reps: l.reps, date: l.date, back: true } };
  }
  if (b.a === "swap") { p.game.swap = { date: t, n: (p.game.swap?.date === t ? p.game.swap.n : 0) + 1 }; await saveGame(env, id, p.game); return {}; }

  // ----- challenge: the person picks the exercise and the number -----
  if (b.a.startsWith("ch-")) {
    const act = b.a.slice(3), saved = await getJSON(env, `${id}:chnow`, null), now = saved && saved.date === t ? saved : null;
    const save = (x) => env.GYM.put(`${id}:chnow`, JSON.stringify(x));
    if (act === "start") {
      if (!feature(p, "chal")) return { error: "Challenges are off for you right now." };
      if (!now && p.chlog.some((x) => x.date === t && (x.ok || x.wait))) return { error: "You did today's challenge. Rest up." };
      const ex = EXERCISES[b.ex] ? b.ex : now?.ex || exerciseOf(t), n = Math.round(+b.n || 0), low = EXERCISES[ex].hold ? 10 : 5, high = EXERCISES[ex].hold ? 300 : 100;
      if (n < low || n > high || n % 5) return { error: `Pick a number from ${low} to ${high}.` };
      await save({ date: t, ex, n, sent: now?.sent || Date.now(), acc: Date.now(), tap: Date.now(), done: 0, from: now?.from || "", mode: isCounted(p) || b.count ? "count" : "" });
      return {};
    }
    if (act === "skip") {
      await env.GYM.delete(`${id}:chnow`);
      if (now?.acc && !b.day) return { say: "Stopped. You can start again any time today" };
      await logChallenge(env, p, { ...(now || { date: t, ex: exerciseOf(t), n: 5 }), date: t, ok: false, skip: true });
      return { say: "No challenge today. You lose nothing", undo: { a: "ch-unskip" } };
    }
    if (act === "unskip") { await env.GYM.put(`${id}:chlog`, JSON.stringify(p.chlog.filter((x) => !(x.date === t && x.skip)))); return { say: "The challenge is open again" }; }
    if (!now || !now.acc) return { error: "Start the challenge first." };
    const sec = Math.round((Date.now() - now.acc) / 1000), limit = +(await env.GYM.get("admin:limit")) || 10, E = EXERCISES[now.ex];
    const win = async () => { await env.GYM.delete(`${id}:chnow`); await logChallenge(env, p, { ...now, sec, ok: true, fast: false }); return { ...(await gain(`${exText(now)} done`)), won: true }; };
    if (act === "five") {
      if (now.mode !== "count") return { error: "Counting isn't on." };
      if (Date.now() - now.tap < 5 * (E.sec || 1) * 1000) return { error: "That was very quick. Finish the 5 first." };
      now.tap = Date.now(); now.done = (now.done || 0) + 5;
      if (now.done < now.n) { await save(now); return {}; }
      return win();
    }
    if (act === "done") {
      if (now.mode === "count" && !E.hold) return { error: "Tap after every 5." };
      if (E.hold && sec < now.n - 2) return { error: `${now.n - sec} more seconds. You can also stop.` };
      if (sec < minSeconds(now.ex, now.n, limit)) { now.sec = sec; await save(now); await logFast(env, p, now, sec); return { fast: sec }; }
      return win();
    }
    if (act === "first") {
      if (!now.sec) return { error: "Tap Done first." };
      const n = p.chlog.filter((x) => x.fast && x.date >= addDays(t, -30) && x.date !== t).length;
      if (n < 2) return win();
      await env.GYM.delete(`${id}:chnow`);
      await logChallenge(env, p, { ...now, ok: false, wait: true, fast: true, sec: now.sec });
      return { say: "Perfecto will take a look, then you get the XP" };
    }
    return { error: "I don't know that action." };
  }

  // ----- crystal -----
  if (b.a === "pts") { // the person places all points again, as often as they like
    const out = {}, have = 3 * (c.level - 1);
    let sum = 0;
    for (const k of STATS.slice(1)) { const n = b.pts?.[k] || 0; if (!Number.isInteger(n) || n < 0) return { error: "That doesn't add up." }; if (n) out[k] = n; sum += n; }
    if (sum > have) return { error: `You have ${plural(have, "point")} in total.` };
    const old = { ...(p.game.pts || {}) };
    p.game.pts = out;
    await saveGame(env, id, p.game);
    return { say: b.back ? "Changed back" : "Points saved", undo: b.back ? undefined : { a: "pts", pts: old, back: true } };
  }
  if (b.a === "wear") {
    if (!TYPES[b.kind] || !typeOpen(p, c, b.kind)) return { error: `That type opens at level ${TYPES[b.kind]?.lv || "?"}.` };
    if (!COLOURS[b.col] || !owns(p, b.col)) return { error: "You don't have that colour yet." };
    const old = look(p, c);
    p.game.type = b.kind; p.game.colour = b.col;
    await saveGame(env, id, p.game);
    return { say: b.back ? "Changed back" : `You're wearing ${COLOURS[b.col].n} ${TYPES[b.kind].n}`, undo: b.back ? undefined : { a: "wear", kind: old.kind, col: old.col, back: true } };
  }
  if (b.a === "dbl") {
    if (c.stats.Discipline < 75 || p.game.dbl === ym) return { error: "You already used it this month." };
    p.game.dbl = ym; p.game.boosts = [...(p.game.boosts || []), { from: t, to: t }];
    await saveGame(env, id, p.game);
    return { ...(await gain("Double XP is on until midnight")), undo: { a: "undbl" } };
  }
  if (b.a === "undbl") {
    if (p.game.dbl !== ym || !(p.game.boosts || []).some((x) => x.from === t && x.to === t)) return { error: "It can only be undone on the same day." };
    delete p.game.dbl; p.game.boosts = p.game.boosts.filter((x) => !(x.from === t && x.to === t));
    await saveGame(env, id, p.game);
    return { say: "Double XP saved for another day" };
  }

  // ----- shop -----
  if (["buy", "shield", "goal", "claim", "sendch"].includes(b.a) && !feature(p, "shop")) return { error: "The shop is closed for you right now." };
  if (b.a === "buy") {
    const k = COLOURS[b.col];
    if (!k || b.col === "emerald") return { error: "Pick a colour." };
    if (owns(p, b.col)) return { error: `${k.n} is already yours.` };
    if (!colourLevel(p, c, b.col)) return { error: `${k.n} opens at level ${k.lv}.` };
    if (c.coins < k.p) return { error: `You need ${num(k.p - c.coins)} more coins.` };
    p.game.colours = [...(p.game.colours || []), b.col]; p.game.colour = b.col;
    if (TYPES[b.kind] && typeOpen(p, c, b.kind)) p.game.type = b.kind;
    addBuy(p, `col:${b.col}`, k.p);
    await saveGame(env, id, p.game);
    return { say: `${k.n} is yours`, undo: { a: "unbuy", id: p.game.buys[p.game.buys.length - 1].id } };
  }
  if (b.a === "shield") {
    if (p.game.shieldBought === ym) return { error: "One shield a month. You have this month's already." };
    if (c.coins < PRICE.shield) return { error: `You need ${num(PRICE.shield - c.coins)} more coins.` };
    p.game.shieldBought = ym; p.game.shields = (p.game.shields || 0) + 1;
    addBuy(p, "shield", PRICE.shield);
    await saveGame(env, id, p.game);
    return { say: "Shield bought", undo: { a: "unbuy", id: p.game.buys[p.game.buys.length - 1].id } };
  }
  if (b.a === "unbuy") {
    const x = (p.game.buys || []).find((q) => q.id === b.id);
    if (!x || x.t < Date.now() - 86400000 || !(x.what === "shield" || x.what.startsWith("col:"))) return { error: "Purchases can be undone for one day." };
    p.game.buys = p.game.buys.filter((q) => q !== x);
    if (x.what === "shield") { p.game.shields = Math.max(0, (p.game.shields || 0) - 1); delete p.game.shieldBought; }
    else { const col = x.what.slice(4); p.game.colours = (p.game.colours || []).filter((q) => q !== col); if (p.game.colour === col) delete p.game.colour; }
    await saveGame(env, id, p.game);
    return { say: `${num(x.n)} coins are back` };
  }
  if (b.a === "goal") {
    const name = plain(b.name, 40), price = Math.round(+b.price || 0), old = p.game.reward || null;
    if (b.name === null) { delete p.game.reward; await saveGame(env, id, p.game); return { say: "Reward removed. Your coins stay", undo: old && { a: "goal", name: old.name, price: old.price } }; }
    if (name.length < 2 || price < 100 || price > 100000) return { error: "Write what you want, and a price from 100 to 100,000 coins." };
    p.game.reward = { name, price };
    await saveGame(env, id, p.game);
    return { say: "Reward saved" };
  }
  if (b.a === "claim") {
    const g = p.game.reward;
    if (!g || c.coins < g.price) return { error: "Not enough coins yet." };
    p.game.rewardsDone = [...(p.game.rewardsDone || []), { ...g, date: t }];
    delete p.game.reward; addBuy(p, "reward", g.price);
    await saveGame(env, id, p.game);
    return { say: `${g.name}. You earned it!` };
  }

  // ----- friends -----
  if (b.a === "addfriend") {
    const code = plain(b.code, 12).toUpperCase().replace(/\s/g, ""), other = parseInt((await env.GYM.get(`code:${code}`)) || "0", 10);
    if (!other) return { error: "No one has that code. Check it and try again." };
    if (other === id) return { error: "That's your own code." };
    if ((await getJSON(env, `${id}:friends`, [])).includes(other)) return { error: "You're already friends." };
    await send(env, other, `<b>${esc(p.name)}</b> wants to be gym friends. You'll both see each other's calendar and PRs. You can hide yours in the app.`, { reply_markup: keyboard([[["Accept", `fy_${id}`], ["Decline", `fn_${id}`]]]) });
    return { say: "Request sent. They can accept or decline" };
  }
  if (b.a === "delfriend") {
    for (const [x, y] of [[id, b.id], [b.id, id]]) { const l = await getJSON(env, `${x}:friends`, []); if (l.includes(y)) await env.GYM.put(`${x}:friends`, JSON.stringify(l.filter((q) => q !== y))); }
    return { say: "Removed. They don't get a message" };
  }
  if (b.a === "sendch") {
    if (!(await getJSON(env, `${id}:friends`, [])).includes(b.id)) return { error: "You're not friends with them." };
    const cost = hasMaker(p, c) ? 0 : PRICE.challenge, o = await loadPlayer(env, b.id), busy = await getJSON(env, `${b.id}:chnow`, null);
    if (c.coins < cost) return { error: `You need ${num(cost - c.coins)} more coins.` };
    if (!chalOn(o) || isPausedPlayer(o) || onBreak(o.game)) return { error: `${o.name} doesn't want challenges right now. You keep your coins.` };
    if ((busy && busy.date === t) || o.chlog.some((q) => q.date === t)) return { error: `${o.name} already has one today. You keep your coins.` };
    if (cost) { addBuy(p, "challenge", cost); await saveGame(env, id, p.game); }
    later(sendChallenge(env, o, calc(o), { ex: EXERCISES[b.ex] ? b.ex : undefined, from: p.name }));
    return { say: `Sent to ${o.name}` };
  }

  // ----- their own rules -----
  if (b.a === "set") {
    const s = await getSettings(env, id), v = b.v, k = b.k;
    if (["morning", "nudges", "weekly", "challenges", "shareDays", "sharePrs"].includes(k) && typeof v === "boolean") s[k] = v;
    else if (k === "goal" && Number.isInteger(v) && v >= 1 && v <= 31) s.goal = v;
    else if (k === "gymDays" && Array.isArray(v)) s.gymDays = [...new Set(v)].filter((x) => Number.isInteger(x) && x >= 0 && x <= 6).sort();
    else if (k === "hours" && Array.isArray(v) && Number.isInteger(v[0]) && Number.isInteger(v[1]) && v[0] >= 6 && v[1] <= 23 && v[1] - v[0] >= 1) { s.chFrom = v[0]; s.chTo = v[1]; }
    else return { error: "That setting can't be saved." };
    await saveSettings(env, id, s);
    return { say: "Saved" };
  }
  if (b.a === "break") {
    const n = Math.round(+b.days || 0), yesterday = addDays(t, -1);
    const list = (p.game.breaks || []).map((x) => (x.to >= t ? { ...x, to: yesterday } : x)).filter((x) => x.from <= x.to);
    if (n) { if (![3, 7, 14, 30, 90].includes(n)) return { error: "Pick how long." }; list.push({ from: t, to: addDays(t, n - 1) }); }
    p.game.breaks = list.slice(-50);
    await saveGame(env, id, p.game);
    if (n) await env.GYM.delete(`${id}:chnow`);
    return { say: n ? `Take your time. Your streak is safe until ${prettyDate(addDays(t, n - 1))}` : "Welcome back!" };
  }
  if (b.a === "ask") {
    const text = String(b.text || "").trim().slice(0, 1000), owner = await ownerId(env);
    if (!text || !owner) return { error: "Write your question first." };
    await send(env, owner, `<b>Question from ${esc(p.name)}</b>\n${esc(text)}`, { reply_markup: keyboard([[["💬 Answer", `y_write_${id}`]]]) });
    return { say: "Sent. The answer comes in the chat" };
  }
  if (b.a === "story") {
    const y = String(b.y || ""), ym = String(b.ym || "");
    if (/^20\d\d$/.test(y) && y <= t.slice(0, 4)) later(sendYear(env, id, y));
    else if (/^20\d\d-(0[1-9]|1[0-2])$/.test(ym) && ym <= t.slice(0, 7)) later(sendCalendar(env, id, ym, id, true));
    else return { error: "Pick a month or a year." };
    return { say: "Your picture is coming to our chat" };
  }
  if (b.a === "export") {
    const out = { name: p.name, saved: t, level: c.level, xp: c.total, coins: c.coins, stats: c.stats, workouts_before_the_bot: p.prev };
    for (const k of ["days", "lifts", "prs", "runs", "chlog", "weights", "settings", "game"]) out[k] = await getJSON(env, `${id}:${k}`, null);
    const form = new FormData();
    form.append("chat_id", String(id));
    form.append("caption", "Everything the gym bot has saved about you.");
    form.append("document", new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }), `my-gym-data-${t}.json`);
    await saved(env);
    const r = await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form })).json();
    return r.ok ? { say: "I sent the file to our chat" } : { error: "The file didn't arrive. Open the chat with the bot and try again." };
  }
  if (b.a === "erase") {
    if (b.word !== "DELETE") return { error: "Type DELETE to confirm." };
    if (await isAdmin(env, id)) return { error: "You run this bot, so your account can't be deleted here." };
    await eraseMember(env, id);
    return { gone: true };
  }
  return { error: "I don't know that action." };
}

// The person's own choice, and final: their data, backup, diary and friend code all go.
async function eraseMember(env, id) {
  await saved(env);
  const kv = env.GYM.raw || env.GYM;
  for (const f of await getJSON(env, `${id}:friends`, [])) await env.GYM.put(`${f}:friends`, JSON.stringify((await getJSON(env, `${f}:friends`, [])).filter((x) => x !== id)));
  const code = await kv.get(`${id}:code`), ckey = await kv.get(`${id}:ckey`);
  let cursor;
  do { const l = await kv.list({ prefix: `${id}:`, cursor }); for (const k of l.keys) await kv.delete(k.name); cursor = l.list_complete ? null : l.cursor; } while (cursor);
  await saved(env); // the friends lists
  env.GYM.forget(id);
  await kv.delete(`backup:v1:${id}`);
  if (code) await kv.delete(`code:${code}`);
  if (ckey) await kv.delete(`ckey:${ckey}`);
  await kv.put("chats", JSON.stringify(JSON.parse((await kv.get("chats")) || "[]").filter((x) => x !== id)));
}

async function memberRequest(request, env, ctx, url) {
  if (url.pathname === "/me") return new Response(ME_HTML.replace("/*CRYSTALS*/", () => CRYSTAL_JS), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" } });
  const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (request.method !== "POST") return json({ error: "Not found." }, 404);
  const user = await appUser(env, request.headers.get("x-init"), true);
  if (!user) return json({ error: "Open this from the button in the bot." }, 403);
  const id = user.id;
  await loadPrices(env);
  try {
    await rememberChat(env, id, user);
    await ensureGame(env, id);
    if (isPausedPlayer(await loadPlayer(env, id)) && !(await isAdmin(env, id))) return json({ error: "Your account is paused. Your progress is safe. Write to Perfecto if you want to come back." });
    const b = await request.json();
    const out = b.a === "home" ? {} : await memberAction(env, ctx, id, b);
    if (out.gone) return json(out);
    await saved(env);
    return json({ ...out, data: await memberData(env, id) });
  } catch (e) {
    console.log("member", e && e.stack);
    if (e && e.notSaved) return json({ error: "Couldn't save that. Try again in a few minutes.", data: await memberData(env, id).catch(() => undefined) }, 503);
    return json({ error: "That didn't work. Nothing was lost. Try again." }, 500);
  }
}

// The button next to the message box opens the member app for everyone (the owner's opens the admin app).
let BASE = "", menuDone = false;
async function loadBase(env) {
  BASE = (await env.GYM.get("public_url")) || "";
  if (menuDone || !BASE) return;
  menuDone = true;
  if ((await env.GYM.get("menu:all")) === "1") return;
  const r = await tg(env, "setChatMenuButton", { menu_button: { type: "web_app", text: "My gym", web_app: { url: `${BASE}/me` } } });
  if (r.ok) await env.GYM.put("menu:all", "1");
}

// Draws the crystals inside the picture page. 
const CRYSTAL_JS = String.raw`(function(){
var G=[.32,.62,.52];
var COL={emerald:[[2.9,.2,.8],G],ruby:[[.12,3,1.9],[.62,.34,.38]],sapphire:[[2.6,1.1,.1],[.34,.44,.66]],amethyst:[[.75,2.3,.14],[.5,.36,.66]],topaz:[[.1,.62,3],[.62,.5,.3]],
lime:[[1.05,.06,3],[.5,.62,.3]],rose:[[.05,1.15,.55],[.66,.46,.54]],ice:[[.95,.16,.07],[.46,.6,.66]],night:[[3.4,3.1,2.7],[.55,.6,.68]],
sunset:[[.03,.62,3.3],[.64,.46,.42],[.22,3,.55]],aurora:[[3,.12,.95],[.42,.56,.62],[.75,2.9,.06]],diamond:[[.1,.07,.03],[.62,.64,.68],null,.045,1.85,1]};
var K={gem:[1,1],mirror:[1.15,1],rough:[1.7,.7],crown:[5,.8],star:[6,.85]};
var LD=[[-.55,-.65,.6,.86,3.6],[.75,-.25,.6,.93,3],[.1,.8,.55,.92,1.7],[-.85,.3,.35,.94,2.2],[.35,-.9,.25,.95,3],[.6,.65,.3,.96,2.2],[.1,-.25,-1,.55,.34]].map(function(l){var n=Math.hypot(l[0],l[1],l[2]);return[l[0]/n,l[1]/n,l[2]/n,l[3],l[4]/(1-l[3])]});
function rad(v){return(100+v*5.3)/360}
function rng(a){return function(){a=a+0x6D2B79F5|0;var t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
function parts(kind,vals){
  var V=vals.map(function(v,i){var t=(-90+72*i)*Math.PI/180;return[rad(v)*Math.cos(t),rad(v)*Math.sin(t)]}),O=[],P=[],i,k;
  for(i=0;i<5;i++){var a=V[i],b=V[(i+1)%5];O.push(a,[(a[0]+b[0])/2*1.14,(a[1]+b[1])/2*1.14])}
  if(kind=='mirror'){var B=[];for(i=0;i<5;i++)[V[(i+4)%5],V[(i+1)%5]].forEach(function(q){B.push([V[i][0]+(q[0]-V[i][0])*.17,V[i][1]+(q[1]-V[i][1])*.17])});
    [[1,.02],[1,-.05],[.84,.13],[.66,.21],[.47,.25],[.78,-.24],[.52,-.44],[.22,-.58]].forEach(function(s){B.forEach(function(p){P.push([p[0]*s[0],p[1]*s[0],s[1]])})});return[P]}
  if(kind=='rough'){var r=rng(11);V.forEach(function(p){P.push([p[0]*.94,p[1]*.94,r()*.24-.12])});var m=(rad(vals[0])+rad(vals[1])+rad(vals[2])+rad(vals[3])+rad(vals[4]))/5/.72;
    for(i=0;i<26;i++){var t=r()*6.283;P.push([Math.cos(t)*.62*m*(.55+.45*r()),Math.sin(t)*.62*m*(.55+.45*r()),(i%2?1:-1)*(.16+.26*r())*Math.min(1,m)])}return[P]}
  if(kind=='crown'){var out=[],ang={0:0,1:27,4:-27,2:54,3:-54},zz={0:-.2,1:0,4:0,2:.2,3:.2};
    [0,4,1,3,2,'a','b','c'].forEach(function(i){var L,w,t,o=i in ang;if(o){L=(.42+rad(vals[i])*1.08)*{0:1.12,1:1.05,4:1.05,2:.78,3:.78}[i];w=.125+.07*rad(vals[i]);t=ang[i]*Math.PI/180}else{var q={a:[.42,-.62],b:[.4,.6],c:[.5,-.07]}[i];L=q[0];t=q[1];w=.13}
      var ax=[Math.sin(t),-Math.cos(t),(i===0||i===1||i===4)?0:.1],n=Math.hypot(ax[0],ax[1],ax[2]);ax=ax.map(function(x){return x/n});var s=[Math.cos(t),Math.sin(t),0],c=[ax[1]*s[2]-ax[2]*s[1],ax[2]*s[0]-ax[0]*s[2],ax[0]*s[1]-ax[1]*s[0]],b=[Math.sin(t)*.1,.84,o?zz[i]:.4],Q=[];
      for(var k=0;k<6;k++){var u=k*Math.PI/3+.32,d=[0,1,2].map(function(j){return s[j]*Math.cos(u)+c[j]*Math.sin(u)});
        Q.push(d.map(function(x,j){return b[j]+x*w*.62}),d.map(function(x,j){return b[j]+ax[j]*L*.3+x*w}),d.map(function(x,j){return b[j]+ax[j]*(L-w*1.75)+x*w*.8+c[j]*w*.1}))}
      Q.push([0,1,2].map(function(j){return b[j]+ax[j]*L+s[j]*w*.12}));out.push(Q)});return out}
  if(kind=='star'){var o2=[];[3,2,4,1,0].forEach(function(i){var t=(-90+72*i)*Math.PI/180,u=[Math.cos(t),Math.sin(t)],s=[-u[1],u[0]],r=rad(vals[i])*.99,Q=[[u[0]*r,u[1]*r,0],[0,0,0]];
      [[.3,.215,.1],[.55,.125,.075]].forEach(function(q){[-1,1].forEach(function(g){Q.push([u[0]*r*q[0]+s[0]*q[1]*g,u[1]*r*q[0]+s[1]*q[1]*g,0]);[1,-1].forEach(function(z){Q.push([u[0]*r*q[0]*.95+s[0]*q[1]*.45*g,u[1]*r*q[0]*.95+s[1]*q[1]*.45*g,z*q[2]*1.5])})})});
      Q.push([u[0]*r*.1+s[0]*.16,u[1]*r*.1+s[1]*.16,0],[u[0]*r*.1-s[0]*.16,u[1]*r*.1-s[1]*.16,0],[u[0]*.06,u[1]*.06,.17],[u[0]*.06,u[1]*.06,-.17]);o2.push(Q)});
    var C=[];for(k=0;k<10;k++){var a2=(-90+36*k)*Math.PI/180,q=k%2?.2:.235;C.push([q*Math.cos(a2),q*Math.sin(a2),.1],[q*.55*Math.cos(a2+.31),q*.55*Math.sin(a2+.31),.26],[q*.6*Math.cos(a2),q*.6*Math.sin(a2),-.12])}o2.push(C);return o2}
  P.push([0,.02,-.7]);for(k=0;k<10;k++){var p=O[k],n2=O[(k+1)%10],mx=(p[0]+n2[0])/2,my=(p[1]+n2[1])/2;P.push([p[0],p[1],.02],[p[0],p[1],-.03],[mx*.8,my*.8,.21],[p[0]*.52,p[1]*.52,.32],[mx*.62,my*.62,-.36],[p[0]*.24,p[1]*.24,-.6])}return[P]}
function hull(P){var n=P.length,R=[],seen={};
  for(var i=0;i<n;i++)for(var j=i+1;j<n;j++)for(var k=j+1;k<n;k++){var a=P[i],b=P[j],c=P[k],ux=b[0]-a[0],uy=b[1]-a[1],uz=b[2]-a[2],vx=c[0]-a[0],vy=c[1]-a[1],vz=c[2]-a[2],x=uy*vz-uz*vy,y=uz*vx-ux*vz,z=ux*vy-uy*vx,l=Math.sqrt(x*x+y*y+z*z);if(l<1e-7)continue;x/=l;y/=l;z/=l;var d=x*a[0]+y*a[1]+z*a[2],pos=0,neg=0;
    for(var q=0;q<n;q++){var e=x*P[q][0]+y*P[q][1]+z*P[q][2]-d;if(e>1e-6)pos=1;else if(e<-1e-6)neg=1;if(pos&&neg)break}
    if(pos&&neg||!pos&&!neg)continue;if(pos){x=-x;y=-y;z=-z;d=-d}var key=Math.round(x*500)+','+Math.round(y*500)+','+Math.round(z*500)+','+Math.round(d*500);if(seen[key])continue;seen[key]=1;R.push(x,y,z,d)}
  return Float64Array.from(R)}
var bk=1;
function env(x,y,z){var e=.015+(z>0?.05*z:0);for(var i=0;i<7;i++){var l=LD[i],c=x*l[0]+y*l[1]+z*l[2]-l[3];if(c>0){var f=c/(1-l[3]),v=l[4]*c*(2-f);if(i==6)v*=bk*(.35+1.3*Math.abs(Math.sin(7*x+5*y+.9)));e+=v}}return e}
var gx=0,gy=0,gz=0,O=[0,0,0];
function shade(H,hx,hy,hz,nx,ny,nz,ior,ab,rt,gold,ch){ // light coming back along one eye ray
  var ci=nz,r0=(ior-1)/(ior+1);r0*=r0;var F=r0+(1-r0)*Math.pow(1-ci,5),ev=F*env(2*ci*nx,2*ci*ny,-1+2*ci*nz),L0=ev*rt[0],L1=ev*rt[1],L2=ev*rt[2],eta=1/ior,k2=Math.sqrt(1-eta*eta*(1-ci*ci)),s=eta*ci-k2,dx=nx*s,dy=ny*s,dz=-eta+nz*s,px=hx,py=hy,pz=hz,T0=1-F,T1=T0,T2=T0,np=H.length;
  for(var b=0;b<8;b++){var t=1e9,m=-1;for(var k=0;k<np;k+=4){var dn=H[k]*dx+H[k+1]*dy+H[k+2]*dz;if(dn>1e-6){var u=(H[k+3]-H[k]*px-H[k+1]*py-H[k+2]*pz)/dn;if(u<t){t=u;m=k}}}if(m<0)break;if(t<0)t=0;
    if(gold>0){var ox=gx-px,oy=gy-py,oz=gz-pz,pr=ox*dx+oy*dy+oz*dz;if(pr>0&&pr<t){var d2=ox*ox+oy*oy+oz*oz-pr*pr,g=gold*(1.7*Math.exp(-d2/.01)+.3*Math.exp(-d2/.05));L0+=T0*g;L1+=T1*g*.66;L2+=T2*g*.16}}
    var q=t*.62;T0*=Math.exp(-ab[0]*q);T1*=Math.exp(-ab[1]*q);T2*=Math.exp(-ab[2]*q);px+=dx*t;py+=dy*t;pz+=dz*t;
    var ax=H[m],ay=H[m+1],az=H[m+2],co=dx*ax+dy*ay+dz*az,s2=ior*ior*(1-co*co),R=1;
    if(s2<1){var ct=Math.sqrt(1-s2);R=r0+(1-r0)*Math.pow(1-ct,5);var w=ct-ior*co,e2=(1-R)*env(dx*ior+ax*w,dy*ior+ay*w,dz*ior+az*w);L0+=T0*e2;L1+=T1*e2;L2+=T2*e2}
    T0*=R;T1*=R;T2*=R;if(T0+T1+T2<.012)break;dx-=2*co*ax;dy-=2*co*ay;dz-=2*co*az}
  O[0]=L0;O[1]=L1;O[2]=L2}
var cache={};
function job(g){var cv=document.getElementById(g.id),c=COL[g.col]||COL.emerald,k=K[g.kind],key=g.kind+g.vals.join();
  if(!cache[key])cache[key]=parts(g.kind,g.vals).map(hull).map(function(H){return H}).reverse();
  var m=g.col=='diamond'?1:k[0],s=function(x){return x*m};
  return{cv:cv,N:cv.width,H:cache[key],a:c[0].map(s),b:(c[2]||c[0]).map(s),two:!!c[2],rt:c[1],disp:c[3]||0,ior:c[4]||1.612,ex:(c[5]||1.15)*(g.kind=='crown'||g.kind=='star'?1.25:1),bk:k[1],gold:(g.gold||0)*(g.kind=='star'?.4:1),gc:g.kind=='crown'?[0,.42,.2]:g.kind=='star'?[0,0,0]:[0,.02,-.12],A:new Float32Array(cv.width*cv.width*4)}}
function pass(j,s){var N=j.N,A=j.A,jx=((s*5)%16+.5)/16,jy=((s*7)%16*1+.5)/16,ab=j.a,mix=[0,0,0];jx=[.5,.125,.875,.25,.75,.0625,.6,.4][s%8];jy=[.5,.625,.375,.125,.875,.3,.06,.94][s%8];bk=j.bk;gx=j.gc[0];gy=j.gc[1];gz=j.gc[2];
  for(var y=0;y<N;y++){var oy=((y+jy)/N*2-1)*1.05;for(var x=0;x<N;x++){var ox=((x+jx)/N*2-1)*1.05;
    for(var p=0;p<j.H.length;p++){var H=j.H[p],t0=-1e9,t1=1e9,h=-1,miss=0;for(var k=0;k<H.length;k+=4){var nz=H[k+2],q=H[k+3]-H[k]*ox-H[k+1]*oy;if(nz>1e-7){var z=q/nz;if(-z>t0){t0=-z;h=k}}else if(nz<-1e-7){var z2=-q/nz;if(z2<t1)t1=z2}else if(q<0){miss=1;break}}
      if(miss||h<0||t0>=t1)continue;var hz=-t0;
      if(j.two){var w=(oy+.3*ox+.45)/.8;w=w<0?0:w>1?1:w;w=w*w*(3-2*w);mix[0]=j.a[0]*(1-w)+j.b[0]*w;mix[1]=j.a[1]*(1-w)+j.b[1]*w;mix[2]=j.a[2]*(1-w)+j.b[2]*w;ab=mix}
      var i=(y*N+x)*4;
      if(j.disp){for(var c=0;c<3;c++){shade(H,ox,oy,hz,H[h],H[h+1],H[h+2],j.ior+j.disp*c,ab,j.rt,j.gold);A[i+c]+=O[c]}}else{shade(H,ox,oy,hz,H[h],H[h+1],H[h+2],j.ior,ab,j.rt,j.gold);A[i]+=O[0];A[i+1]+=O[1];A[i+2]+=O[2]}
      A[i+3]++;break}}}}
function paint(j,n){var x=j.cv.getContext('2d'),im=x.createImageData(j.N,j.N),d=im.data,A=j.A;for(var i=0;i<A.length;i+=4){var a=A[i+3];if(!a)continue;for(var c=0;c<3;c++){var v=A[i+c]/a*j.ex;v=v*(1+v*.12)/(1+v*.62);d[i+c]=255*Math.pow(v>1?1:v,1/2.2)+.5}d[i+3]=a/n*255+.5}x.putImageData(im,0,0);var g=document.getElementById(j.cv.id+'g');if(g)g.getContext('2d').drawImage(j.cv,0,0,g.width,g.height)}
window.gems=function(list,budget){var t=performance.now(),J=list.map(job),n=0;do{J.forEach(function(j){pass(j,n)});n++;var e=performance.now()-t}while(n<8&&e+e/n<(budget||2600));J.forEach(function(j){paint(j,n)});window.gemPasses=n;window.gemMs=performance.now()-t}
})();
`;

// The member app page (readable copy: gym_member_app.html).
const ME_HTML = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>My gym<\/title>\n<script src=\"https://telegram.org/js/telegram-web-app.js\"><\/script>\n<link href=\"https://fonts.googleapis.com/css2?family=Saira+Condensed:wght@600;700;800&family=Saira+Semi+Condensed:wght@400;500;600&display=swap\" rel=\"stylesheet\">\n<style>\n:root{--bg:#071311;--card:#0F231E;--card2:#17342D;--line:#21463D;--txt:#EEF7F0;--mut:#9CBBAE;--gold:#F2C14E;--ink:#0A1F1A;--green:#1B7A5F;--mint:#8FE8C0;--hue:#0E3B31;--bot:max(var(--tg-safe-area-inset-bottom,0px),env(safe-area-inset-bottom,0px))}\n*{box-sizing:border-box;margin:0;-webkit-tap-highlight-color:transparent}\nhtml,body{background:var(--bg)}body{color:var(--txt);font:400 17px/1.4 'Saira Semi Condensed',system-ui,sans-serif;padding:var(--tg-content-safe-area-inset-top,0px) 0 calc(90px + var(--bot));min-height:100vh}\nbutton,input,textarea{font:inherit;color:inherit;border:0;background:none;border-radius:0}button{cursor:pointer;text-align:inherit}:focus-visible{outline:3px solid var(--mint);outline-offset:2px}\nh1,h2,.c{font-family:'Saira Condensed',system-ui,sans-serif}h1{font-weight:800;font-size:36px;line-height:1}h2{font-weight:700;font-size:25px;line-height:1.1;margin:28px 0 10px}\n.wrap{max-width:560px;margin:0 auto;padding:18px 16px 0}.mut{color:var(--mut)}.small{font-size:15px}.gold{color:var(--gold)}\n.top{position:relative;background:radial-gradient(circle 260px at 78% 100px,var(--hue),var(--bg))}.top:after{content:\"\";position:absolute;left:0;right:0;bottom:0;height:90px;background:linear-gradient(transparent,var(--bg))}.top>*{position:relative;z-index:1}\n.card{background:var(--card);border-radius:18px;padding:18px 16px}.card+.card{margin-top:12px}.card h3{font:700 27px/1.1 'Saira Condensed',system-ui,sans-serif}\n.btn{display:inline-block;background:var(--card2);font-weight:600;border-radius:13px;min-height:46px;padding:10px 16px;text-align:center}.btn.go{background:var(--gold);color:var(--ink)}.btn.big{display:block;width:100%;min-height:56px;font-size:19px;margin-top:14px}.btn.thin{background:none;box-shadow:inset 0 0 0 1.5px var(--line)}.btn.bad{background:#4A1D14;color:#FFC9B8}.btn:disabled{opacity:.5}\n.two{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}.two .btn{flex:1 1 40%}\n.bar{height:14px;border-radius:7px;background:#1C3A32;overflow:hidden}.bar u{display:block;height:100%;border-radius:7px;background:var(--gold);transition:width .5s}\n.chips{display:flex;flex-wrap:wrap;gap:8px}.chip{background:var(--card2);border-radius:12px;min-height:44px;padding:9px 14px;font-weight:500}.chip.on{background:var(--mint);color:var(--ink);font-weight:600}\n.in{width:100%;background:#0A1B17;border:1.5px solid var(--line);border-radius:12px;padding:11px 14px;min-height:50px;font-size:17px;color-scheme:dark}textarea.in{min-height:90px;display:block;resize:vertical}\n.step{display:flex;align-items:center;justify-content:space-between;gap:10px}.step button{width:52px;height:52px;border-radius:14px;background:var(--card2);font:700 30px/1 'Saira Condensed',sans-serif;text-align:center;flex:none}.step b{font:800 44px/1 'Saira Condensed',sans-serif;text-align:center;flex:1}\n.wk{display:grid;grid-template-columns:repeat(7,1fr);gap:7px;text-align:center;font-size:14px;color:var(--mut)}.wk i{display:block;height:34px;border-radius:10px;background:var(--card2);margin-bottom:4px}.wk .y i{background:var(--gold)}.wk .t i{box-shadow:inset 0 0 0 2.5px var(--mint)}\n.row{display:flex;align-items:center;gap:12px;width:100%;padding:13px 0;border-bottom:1px solid var(--line)}.row:last-child{border:0}.row>div{flex:1;min-width:0}.row b{display:block;font:700 21px/1.15 'Saira Condensed',system-ui,sans-serif}.row span{display:block;font-size:15px;line-height:1.3;color:var(--mut)}.row img{width:54px;height:54px;flex:none}\n.sw{position:relative;flex:none;width:54px;height:33px;border-radius:17px;background:#38564C;transition:background .15s}.sw:after{content:\"\";position:absolute;left:3px;top:3px;width:27px;height:27px;border-radius:50%;background:#fff;transition:transform .15s}.sw.on{background:#2FA37D}.sw.on:after{transform:translateX(21px)}\n.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:5px}.cal em{font-style:normal;font-size:13px;color:var(--mut);text-align:center}.cal button,.cal u{text-decoration:none;display:block;min-height:54px;border-radius:9px;background:var(--card);color:#7FA294;padding:5px 6px;font-size:11.5px;line-height:1.15;overflow:hidden;text-align:left;width:100%}.cal b{display:block;font:700 17px/1.1 'Saira Condensed',sans-serif}.cal .y{background:var(--green);color:#fff}.cal .r{background:#154F6B;color:#fff}.cal u{background:none;color:#3E5F55}.cal .t{box-shadow:inset 0 0 0 2.5px var(--gold)}\n.seg{display:grid;grid-template-columns:1fr 1fr;background:var(--card);border-radius:13px;padding:4px;margin-bottom:16px}.seg button{min-height:44px;border-radius:10px;text-align:center;font-weight:600;color:var(--mut)}.seg .on{background:var(--mint);color:var(--ink)}\n.minis{display:grid;grid-template-columns:repeat(3,1fr);gap:16px 14px;margin:18px 0 10px;align-items:start}.mini span{display:flex;justify-content:space-between;font:700 18px/1.2 'Saira Condensed',sans-serif}.mini div{display:grid;grid-template-columns:repeat(7,1fr);gap:2.5px;margin-top:4px}.mini u{aspect-ratio:1;border-radius:3px;background:#1C3A32}.mini .y{background:var(--gold)}.mini .r{background:#4FA9D6}.mini .f{background:#0D201B}.mini:disabled{opacity:.55}\n.tabs{position:fixed;left:0;right:0;bottom:0;background:#0A1B17;border-top:1px solid var(--line);padding-bottom:var(--bot);z-index:5}.tabs div{max-width:560px;margin:0 auto;display:grid;grid-template-columns:repeat(5,1fr)}.tabs button{padding:9px 0 8px;text-align:center;font-size:13.5px;font-weight:500;color:var(--mut)}.tabs svg{display:block;margin:0 auto 1px;width:25px;height:25px;fill:none;stroke:currentColor;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.tabs .on{color:var(--gold);font-weight:600}\n.shade{position:fixed;inset:0;background:#000000a8;z-index:9;display:flex;align-items:flex-end}.sheet{background:var(--card);width:100%;max-width:560px;max-height:92vh;overflow-y:auto;margin:0 auto;border-radius:20px 20px 0 0;padding:22px 18px calc(18px + var(--bot))}.sheet h2{margin:0 0 6px;font-size:30px}.sheet h4{font-weight:500;font-size:15px;color:var(--mut);margin:16px 0 8px}\n.toast{position:fixed;left:14px;right:14px;bottom:calc(88px + var(--bot));background:var(--txt);color:var(--ink);border-radius:13px;padding:8px 8px 8px 16px;min-height:56px;z-index:12;max-width:532px;margin:0 auto;font-weight:500;display:flex;align-items:center;gap:10px}.toast span{flex:1}.toast button{background:var(--ink);color:#fff;border-radius:10px;padding:9px 16px;font-weight:600;min-height:42px}.toast.err{background:#FFC9B8}\n.gem{position:relative;width:100%;max-width:390px;margin:0 auto;aspect-ratio:1}.gem img{position:absolute;inset:9%;width:82%;height:82%}.gem svg{position:absolute;inset:9%;width:82%;height:82%;overflow:visible;pointer-events:none}.gem div{position:absolute;line-height:1.05;font-size:14px;color:#C2DDD0;white-space:nowrap}.gem b{font:800 29px/1 'Saira Condensed',sans-serif;color:#fff;display:block}.gem b i{font-style:normal;font-size:18px;color:var(--gold);margin-left:4px}\n.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.tiles.f{grid-template-columns:repeat(5,1fr)}.tile{background:var(--card);border-radius:13px;text-align:center;padding:4px 2px 9px;font-weight:600;font-size:14.5px;line-height:1.2}.tile img{width:100%;aspect-ratio:1;display:block}.tile span{display:block;font-weight:400;font-size:13px;color:var(--mut)}.tile.on{box-shadow:inset 0 0 0 2.5px var(--gold)}\n.dock{position:sticky;bottom:calc(72px + var(--bot));z-index:4;background:#0A1B17f2;border:1px solid var(--line);border-radius:18px;padding:12px;margin-top:16px}\n.ch{background:var(--gold);color:var(--ink)}.ch .mut{color:#5B4510}.ch .btn{background:#E0AB34}.ch .btn.go{background:var(--ink);color:#fff}.ch .chip{background:#E0AB34}.ch .chip.on{background:var(--ink);color:#fff}.ch .step button{background:#E0AB34}.ch .step b{font-size:76px}\n.coins{display:grid;grid-template-columns:repeat(10,1fr);gap:5px;margin:12px 0}.coins i{aspect-ratio:1;border-radius:50%;background:#17332C;box-shadow:inset 0 0 0 2px #28493F}.coins i.on{background:var(--gold);box-shadow:inset 0 0 0 3px #C08F22}\n.up{position:fixed;inset:0;z-index:20;background:radial-gradient(circle 420px at 50% 42%,var(--hue),#04100D);display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px}.up img{width:270px;height:270px;animation:pop .7s cubic-bezier(.2,1.4,.4,1)}.up b{font:800 104px/.9 'Saira Condensed',sans-serif}@keyframes pop{from{transform:scale(.3);opacity:0}}\n.mid{padding:90px 24px;text-align:center}@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}\n<\/style><\/head><body><div id=\"app\"><div class=\"mid mut\">Loading<\/div><\/div>\n<script>/*CRYSTALS*/<\/script>\n<script>\nconst tg = window.Telegram && Telegram.WebApp, $ = (q) => document.querySelector(q), $$ = (q) => [...document.querySelectorAll(q)], esc = (s) => String(s ?? \"\").replace(/[&<>\"]/g, (c) => ({ \"&\": \"&amp;\", \"<\": \"&lt;\", \">\": \"&gt;\", '\"': \"&quot;\" })[c]);\nconst num = (n) => String(n).replace(/\\B(?=(\\d{3})+$)/g, \",\"), pl = (n, w) => `${num(n)} ${w}${n === 1 ? \"\" : \"s\"}`, cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);\nconst MONTH = \"January February March April May June July August September October November December\".split(\" \"), DAY = \"Sun Mon Tue Wed Thu Fri Sat\".split(\" \"), nice = (d) => `${+d.slice(8)} ${MONTH[+d.slice(5, 7) - 1].slice(0, 3)}`;\nconst add = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10), wd = (d) => new Date(d + \"T00:00Z\").getUTCDay(), when = (d) => (d === D.today ? \"Today\" : d === add(D.today, -1) ? \"Yesterday\" : `${DAY[wd(d)]}, ${nice(d)}`);\nconst time = (m) => { m = Math.round(m); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : \"\"}`; };\nconst STATS = [\"Discipline\", \"Strength\", \"Core\", \"Endurance\", \"Power\"], HUE = { emerald: \"#0E3B31\", ruby: \"#4A1220\", sapphire: \"#10265E\", amethyst: \"#3C1B5C\", topaz: \"#4A3510\", lime: \"#2B4210\", rose: \"#4A2234\", ice: \"#1C3E4A\", sunset: \"#4F2030\", aurora: \"#2C2468\", night: \"#23262E\", diamond: \"#2C3138\" };\nconst A = (o) => `data-a='${esc(JSON.stringify(o)).replace(/'/g, \"&#39;\")}'`;\nlet D = null, tab = \"today\", busy = false, month = \"\", TRY = null, PTS = null, C = null, E = null, start = 0, drafts = { ask: \"\", code: \"\", rn: \"\", rp: \"\" };\n\n// ----- talking to the bot -----\nasync function call(b) {\n  if (busy) return null;\n  busy = true; $$(\".btn\").forEach((x) => (x.disabled = true));\n  let r;\n  try { r = await (await fetch(\"me/api\", { method: \"POST\", headers: { \"content-type\": \"application/json\", \"x-init\": (tg && tg.initData) || \"\" }, body: JSON.stringify(b) })).json(); }\n  catch { r = { error: \"No connection. Check before you try again, it may have arrived.\" }; }\n  busy = false;\n  if (r.gone) { $(\"#app\").innerHTML = `<div class=\"mid\"><h1>Everything is deleted<\/h1><p class=\"mut\" style=\"margin-top:14px\">Thanks for training with us. If you ever come back, send /start and you begin fresh.<\/p><\/div>`; $$(\".shade\").forEach((x) => x.remove()); return r; }\n  if (r.data) { D = r.data; PTS = { ...D.pts }; for (const b of later.values()) { D.set[b.k] = b.v; if (b.k === \"goal\") D.goal = b.v; } }\n  if (!D) { $(\"#app\").innerHTML = `<div class=\"mid\"><h1>Can't open this<\/h1><p class=\"mut\" style=\"margin-top:14px\">${esc(r.error || \"\")}<\/p><\/div>`; return r; }\n  draw(true);\n  if (r.error) toast(r.error, null, true); else if (r.say) toast(r.say, r.undo);\n  if (r.news && r.news.length) party(r.news);\n  if (tg && tg.HapticFeedback && b.a !== \"home\") tg.HapticFeedback.notificationOccurred(r.error ? \"error\" : \"success\");\n  return r;\n}\n// Quick taps are shown at once and saved together, a moment after the last one.\nconst later = new Map(); let lt;\nfunction soon(b) { later.set(b.k, b); clearTimeout(lt); lt = setTimeout(sendLater, 900); }\nasync function sendLater() { clearTimeout(lt); while (later.size) { if (busy) { lt = setTimeout(sendLater, 300); return; } const [k, b] = later.entries().next().value; later.delete(k); await call(b); } }\ndocument.addEventListener(\"visibilitychange\", () => { if (document.hidden) sendLater(); });\nlet tt;\nfunction toast(text, undo, bad) {\n  $$(\".toast\").forEach((x) => x.remove());\n  const e = document.createElement(\"div\"); e.className = \"toast\" + (bad ? \" err\" : \"\"); e.setAttribute(\"role\", \"status\");\n  e.innerHTML = `<span>${esc(text)}<\/span>${undo ? `<button ${A(undo)}>Undo<\/button>` : \"\"}`;\n  document.body.append(e); clearTimeout(tt); tt = setTimeout(() => e.remove(), undo ? 9000 : bad ? 6000 : 3000);\n}\nfunction sheet(html) { close(); const e = document.createElement(\"div\"); e.className = \"shade\"; e.innerHTML = `<div class=\"sheet\" role=\"dialog\" aria-modal=\"true\">${html}<\/div>`; document.body.append(e); bb(); setTimeout(work, 30); return e; }\nfunction close() { $$(\".shade,.toast\").forEach((x) => x.remove()); E = null; bb(); }\nconst bb = () => { if (tg && tg.BackButton) ($(\".shade\") || TRY || tab !== \"today\" ? tg.BackButton.show() : tg.BackButton.hide()); };\nfunction party(news) {\n  const n = news[0], e = document.createElement(\"div\"); e.className = \"up\";\n  e.innerHTML = n.k === \"level\" ? `${gem({ ...D.look }, 420)}<div class=\"gold c\" style=\"font-weight:700;font-size:30px;margin-top:6px\">Level up<\/div><b>${n.to}<\/b><p style=\"margin-top:14px\">${n.opened.length ? `${n.opened.join(\" and \")} crystal is open. ` : \"\"}You have ${pl(D.points, \"point\")} to spend.<\/p>` : `${gem({ ...D.look }, 420)}<h1 style=\"margin-top:10px\">${esc(n.name)}<\/h1><p style=\"margin-top:12px;max-width:300px\">${esc(n.text)}<\/p>`;\n  e.innerHTML += `<button class=\"btn go big\" style=\"max-width:300px\" data-next>Nice<\/button>`;\n  e.onclick = (x) => { if (x.target.closest(\"[data-next]\")) { e.remove(); if (news.length > 1) party(news.slice(1)); } };\n  document.body.append(e); setTimeout(work, 10);\n}\n\n// ----- crystals -----\nconst pics = {}, queue = [];\nfunction gem(L, n = 170, extra = \"\") { const l = { kind: L.kind, col: L.col, vals: L.vals, gold: L.gold || 0 }, key = JSON.stringify(l) + n; if (!pics[key] && !queue.some((q) => q.key === key)) queue[n > 200 ? \"unshift\" : \"push\"]({ key, l, n }); return `<img alt=\"\" ${extra} data-g='${key}' src=\"${pics[key] || \"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==\"}\">`; }\nlet working = false;\nfunction work() {\n  if (working) return; const q = queue.shift(); if (!q) return; working = true;\n  const c = document.createElement(\"canvas\"); c.id = \"work\"; c.width = c.height = q.n; c.style.display = \"none\"; document.body.append(c);\n  try { gems([{ id: \"work\", ...q.l }], q.n > 200 ? 480 : 110); pics[q.key] = c.toDataURL(); } catch {}\n  c.remove(); $$(\"[data-g]\").forEach((i) => { if (i.dataset.g === q.key && pics[q.key]) i.src = pics[q.key]; });\n  working = false; if (queue.length) setTimeout(work, 24);\n}\nconst crad = (v) => (100 + v * 5.3) / 360;\nconst tips = (kind, vals) => vals.map((v, i) => { if (kind === \"crown\") { const t = ([0, 27, 54, -54, -27][i] * Math.PI) / 180, L = (0.42 + crad(v) * 1.08) * [1.12, 1.05, 0.78, 0.78, 1.05][i]; return [Math.sin(t) * (0.1 + L), 0.84 - Math.cos(t) * L]; } const t = ((-90 + 72 * i) * Math.PI) / 180, r = crad(v) * (kind === \"star\" ? 0.99 : 1); return [r * Math.cos(t), r * Math.sin(t)]; });\nconst shape = (s) => { const m = Math.max(50, ...Object.values(s)); return STATS.map((k) => Math.round((s[k] / m) * 50)); };\n\n// ----- today -----\nfunction today() {\n  const d = D.days[D.today], ran = D.runs.filter((r) => r.date === D.today), hi = D.hour < 5 ? \"Hello\" : D.hour < 12 ? \"Good morning\" : D.hour < 18 ? \"Good afternoon\" : \"Good evening\", n = D.weekDays.length, m = Object.keys(D.days).filter((x) => x.startsWith(D.today.slice(0, 7)) && D.days[x].type === \"gym\").length;\n  let q;\n  if (d && d.type === \"gym\") q = `<div class=\"mint small\" style=\"color:var(--mint)\">Done today<\/div><h3>${esc(d.muscles.join(\" and \") || \"Workout\")}<\/h3><p class=\"mut\">${[d.place, d.minutes ? time(d.minutes) : \"\"].filter(Boolean).map(esc).join(\", \") || \"Great work. Rest well.\"}<\/p><div class=\"two\"><button class=\"btn\" data-day=\"${D.today}\">Change<\/button><button class=\"btn\" data-lift>Add a lift<\/button>${D.runOn ? `<button class=\"btn\" data-run>Add a run<\/button>` : \"\"}<\/div>`;\n  else if (d && d.type === \"rest\") q = `<h3>Rest day<\/h3><p class=\"mut\">Muscles grow while you rest.<\/p><div class=\"two\"><button class=\"btn\" data-day=\"${D.today}\">I trained after all<\/button><button class=\"btn\" ${A({ a: \"day\", date: D.today, info: null })}>Undo rest day<\/button><\/div>`;\n  else q = `<div class=\"small mut\">${ran.length ? \"You ran today. If you also train:\" : D.quest.double ? \"Double XP today\" : \"Idea for today\"}<\/div><div style=\"display:flex;justify-content:space-between;gap:10px;align-items:baseline\"><h3>${esc(D.quest.muscles.join(\" and \") || \"Any workout\")}<\/h3><b class=\"c gold\" style=\"font-size:23px;white-space:nowrap\">+${D.quest.xp} XP<\/b><\/div>\n<button class=\"btn go big\" ${A({ a: \"day\", date: D.today, info: { type: \"gym\", muscles: D.quest.muscles, place: D.place } })}>I trained this<\/button><div class=\"two\"><button class=\"btn\" data-day=\"${D.today}\">Something else<\/button><button class=\"btn\" ${A({ a: \"swap\" })}>Another idea<\/button>${D.runOn ? `<button class=\"btn\" data-run>I ran<\/button>` : \"\"}<button class=\"btn\" ${A({ a: \"day\", date: D.today, info: { type: \"rest\" } })}>Rest day<\/button><\/div>`;\n  return `<div class=\"top\"><div class=\"wrap\" style=\"display:flex;align-items:center\"><div style=\"flex:1\"><div class=\"mut\">${hi}, ${esc(D.me.name)}<\/div><div style=\"display:flex;align-items:flex-end;gap:9px;margin-top:10px\"><span class=\"c\" style=\"font-weight:800;font-size:92px;line-height:.76\">${D.level}<\/span><span class=\"c gold\" style=\"font-weight:600;font-size:22px;line-height:1\">Level<\/span><\/div><\/div><button data-t=\"crystal\" aria-label=\"Open my crystal\" style=\"width:168px;height:160px;margin:-8px -10px -14px 0\">${gem(D.look, 420, 'style=\"width:168px;height:168px\"')}<\/button><\/div>\n<div class=\"wrap\" style=\"padding-top:14px\"><div class=\"bar\"><u style=\"width:${Math.max(2, (D.into / D.need) * 100)}%\"><\/u><\/div><div style=\"display:flex;justify-content:space-between;margin-top:6px\"><span class=\"gold\" style=\"font-weight:600\">${num(D.left)} XP to level ${D.level + 1}<\/span><span class=\"mut\">${num(D.coins)} coins<\/span><\/div><\/div><\/div>\n<div class=\"wrap\">${D.rest ? `<div class=\"card\" style=\"margin-bottom:12px\"><h3>You're on a break<\/h3><p class=\"mut\">Your streak is safe until ${nice(D.rest)}. The bot stays quiet until then.<\/p><button class=\"btn big\" ${A({ a: \"break\", days: 0 })}>I'm back<\/button><\/div>` : \"\"}\n<div class=\"card\">${q}<\/div>${chal()}\n<h2>This week: ${n >= 3 ? `${pl(n, \"day\")}, quest done` : `${n} of 3 days`}<\/h2><div class=\"wk\">${[0, 1, 2, 3, 4, 5, 6].map((i) => { const x = add(D.week, i); return `<div class=\"${D.weekDays.includes(x) ? \"y\" : \"\"} ${x === D.today ? \"t\" : \"\"}\"><i><\/i>${DAY[wd(x)][0]}<\/div>`; }).join(\"\")}<\/div><p class=\"mut small\" style=\"margin-top:8px\">${D.streak > 1 ? `${D.streak} weeks in a row. ` : \"\"}Any 3 days count, also runs.<\/p>\n<h2>${MONTH[+D.today.slice(5, 7) - 1]}: ${m} of ${D.goal}<\/h2><div class=\"bar\"><u style=\"width:${Math.min(100, (m / D.goal) * 100)}%\"><\/u><\/div><\/div>`;\n}\n\nconst exOf = (k) => D.exercises.find((e) => e.k === k), exName = (k) => (exOf(k).hold ? \"seconds of plank\" : exOf(k).n);\nfunction chal() {\n  const h = D.ch, won = h.log.find((x) => x.ok), wait = h.log.find((x) => x.wait), skip = h.log.find((x) => x.skip), box = (x) => `<div class=\"card ch\">${x}<\/div>`;\n  if (D.rest) return \"\";\n  if (!h.on) return D.set.challenges ? \"\" : `<div class=\"card\"><h3>Challenges are off<\/h3><p class=\"mut\">You turned them off. They stay off until you want them.<\/p><button class=\"btn big\" ${A({ a: \"set\", k: \"challenges\", v: true })}>Turn them on<\/button><\/div>`;\n  if (won) return `<div class=\"card\"><div class=\"small\" style=\"color:var(--mint)\">Challenge done<\/div><h3>${esc(cap(won.what))}<\/h3><\/div>`;\n  if (wait) return `<div class=\"card\"><h3>${esc(cap(wait.what))}<\/h3><p class=\"mut\">Perfecto will take a look, then you get the XP.<\/p><\/div>`;\n  if (h.now && h.now.acc) {\n    const x = h.now, hold = exOf(x.ex).hold;\n    if (!start) start = Date.now() - Math.max(0, Math.min(36e5, Date.now() - x.acc));\n    if (x.mode === \"count\" && !hold) return box(`<h3>${cap(exName(x.ex))}<\/h3><div class=\"c\" style=\"font-weight:800;font-size:88px;line-height:1;text-align:center\">${x.done || 0}<span style=\"font-size:40px\"> of ${x.n}<\/span><\/div><p class=\"mut\" style=\"text-align:center\">Phone on the floor. Tap after every 5.<\/p><button class=\"btn go big\" ${A({ a: \"ch-five\" })}>5 more done<\/button><button class=\"btn big\" ${A({ a: \"ch-skip\" })}>Stop<\/button>`);\n    return box(`<h3>${x.n} ${exName(x.ex)}<\/h3><div class=\"c\" id=\"clock\" data-n=\"${hold ? x.n : 0}\" style=\"font-weight:800;font-size:88px;line-height:1.05;text-align:center\">0:00<\/div><button class=\"btn go big\" ${A({ a: \"ch-done\" })}>Done<\/button><button class=\"btn big\" ${A({ a: \"ch-skip\" })}>Stop<\/button>`);\n  }\n  start = 0;\n  if (skip && !h.now) return `<div class=\"card\"><h3>No challenge today<\/h3><p class=\"mut\">That's fine. You lost nothing.<\/p><button class=\"btn big\" ${A({ a: \"ch-unskip\" })}>Do one anyway<\/button><\/div>`;\n  if (!C) C = { ex: h.now ? h.now.ex : D.todayEx, n: h.now ? h.now.n : exOf(D.todayEx).n0 };\n  return box(`<div style=\"display:flex;justify-content:space-between;align-items:baseline;gap:8px\"><h3>${h.now ? `Sudden challenge${h.now.from ? ` from ${esc(h.now.from)}` : \"\"}` : \"Want a quick challenge?\"}<\/h3><\/div><p class=\"mut\">+40 XP, +50 coins. You choose what and how many.<\/p><div class=\"chips\" style=\"margin:12px 0\">${D.exercises.map((e) => `<button class=\"chip ${e.k === C.ex ? \"on\" : \"\"}\" data-ex=\"${e.k}\">${cap(e.n)}<\/button>`).join(\"\")}<\/div>\n<div class=\"step\"><button data-n=\"-5\" aria-label=\"5 fewer\">−<\/button><b>${C.n}<\/b><button data-n=\"5\" aria-label=\"5 more\">+<\/button><\/div><p class=\"mut\" style=\"text-align:center\">${exName(C.ex)}<\/p><button class=\"btn go big\" ${A({ a: \"ch-start\", ex: C.ex, n: C.n })}>Start<\/button><button class=\"btn big\" ${A({ a: \"ch-skip\", day: true })}>Not today<\/button>`);\n}\n\n// ----- crystal -----\nfunction crystal() {\n  const s = { ...D.stats }; for (const k of STATS) s[k] += (PTS[k] || 0) - (D.pts[k] || 0);\n  const vals = shape(s), L = { kind: TRY ? TRY.kind : D.look.kind, col: TRY ? TRY.col : D.look.col, vals, gold: D.look.gold }, T = tips(L.kind, vals), at = (v) => 50 + (v / 1.05) * 41;\n  const labs = STATS.map((k, i) => { const [x, y] = T[i], X = at(x), Y = at(y), up = D.stats[k] - D.was[k] ; const st = i === 0 ? `left:${X}%;top:${Math.max(0, Y - 14)}%;transform:translateX(-50%);text-align:center` : i === 1 || i === 2 ? `right:0;top:${Math.min(88, Y - (i === 1 ? 10 : -1))}%;text-align:right` : `left:0;top:${Math.min(88, Y - (i === 4 ? 10 : -1))}%`; return `<div style=\"${st}\">${k}<b>${s[k]}${up > 0 && !changed() ? `<i>+${up}<\/i>` : \"\"}<\/b><\/div>`; }).join(\"\");\n  const old = D.wasVals && !TRY && !changed() && L.kind !== \"crown\" ? `<svg viewBox=\"-1.05 -1.05 2.1 2.1\"><path d=\"M${tips(L.kind, D.wasVals).map((p) => p.map((q) => q.toFixed(3)).join(\",\")).join(\"L\")}Z\" fill=\"none\" stroke=\"#fff\" stroke-width=\".014\" stroke-linejoin=\"round\"/><\/svg>` : \"\";\n  const used = Object.values(PTS).reduce((a, b) => a + b, 0), have = 3 * (D.level - 1), next = D.rewards.find((r) => D.stats.Discipline < r.at);\n  const t = TRY && D.types.find((x) => x.k === TRY.kind), c = TRY && D.colours.find((x) => x.k === TRY.col), mine = TRY && TRY.kind === D.look.kind && TRY.col === D.look.col;\n  let dock = \"\";\n  if (TRY && !mine) {\n    const short = c.p - D.coins, no = !t.open ? `${t.n} opens at level ${t.lv}` : !c.own && c.lv ? `${c.n} opens at level ${c.lv}` : !c.own && short > 0 ? `${num(short)} more coins, about ${pl(Math.ceil(short / 100), \"workout\")}` : \"\";\n    dock = `<div class=\"dock\"><b class=\"c\" style=\"font-weight:700;font-size:23px\">${c.n} ${t.n}<\/b><div class=\"mut small\">${no || (c.own ? \"Yours to wear\" : `${num(c.p)} coins, ${num(D.coins - c.p)} left after`)}<\/div><div class=\"two\">${no ? \"\" : c.own ? `<button class=\"btn go\" ${A({ a: \"wear\", kind: TRY.kind, col: TRY.col })}>Wear it<\/button>` : `<button class=\"btn go\" ${A({ a: \"buy\", col: TRY.col, kind: TRY.kind })}>Buy for ${num(c.p)}<\/button>`}<button class=\"btn\" data-mine>Back to mine<\/button><\/div><\/div>`;\n  }\n  return `<div class=\"top\" style=\"--hue:${HUE[L.col]};background:radial-gradient(circle 290px at 50% 220px,var(--hue),var(--bg))\"><div class=\"wrap\"><div style=\"display:flex;justify-content:space-between;align-items:baseline\"><h1>${TRY && !mine ? \"Trying on\" : esc(D.me.name)}<\/h1><span class=\"gold\" style=\"font-weight:600\">${esc(D.title) || `Level ${D.level}`}<\/span><\/div><div class=\"gem\" style=\"margin-top:14px\">${gem(L, 420)}${old}${labs}<\/div>${old ? `<p class=\"mut small\" style=\"text-align:center\">White line: you 30 days ago<\/p>` : \"\"}<\/div><\/div>\n<div class=\"wrap\">${have ? `<h2>${have - used ? `${pl(have - used, \"point\")} to spend` : \"Your points\"}<\/h2><p class=\"mut small\" style=\"margin:-4px 0 8px\">Move them any time, it's free. Discipline is only earned.<\/p><div class=\"card\">${STATS.slice(1).map((k) => `<div class=\"row\" style=\"padding:8px 0\"><div><b>${k}<\/b><span>${PTS[k] || 0} of your points<\/span><\/div><div class=\"step\" style=\"flex:0 0 auto\"><button data-pt=\"${k},-1\" aria-label=\"Take one from ${k}\" ${PTS[k] ? \"\" : \"disabled style='opacity:.35'\"}>−<\/button><button data-pt=\"${k},1\" aria-label=\"Add one to ${k}\" ${used < have ? \"\" : \"disabled style='opacity:.35'\"}>+<\/button><\/div><\/div>`).join(\"\")}${changed() ? `<div class=\"two\"><button class=\"btn go\" ${A({ a: \"pts\", pts: PTS })}>Save<\/button><button class=\"btn\" data-ptback>Cancel<\/button><\/div>` : used ? `<button class=\"btn thin\" style=\"margin-top:10px\" data-ptzero>Take all points back<\/button>` : \"\"}<\/div>` : \"\"}\n<h2>Type<\/h2><div class=\"tiles f\">${D.types.map((x) => `<button class=\"tile ${L.kind === x.k ? \"on\" : \"\"}\" data-kind=\"${x.k}\">${gem({ ...D.look, kind: x.k, gold: 0 }, 130)}${x.n}<span>${x.open ? \"Yours\" : `Level ${x.lv}`}<\/span><\/button>`).join(\"\")}<\/div>\n<h2>Colour<\/h2><p class=\"mut small\" style=\"margin:-4px 0 10px\">Tap any to try it on. Nothing is bought until you say so.<\/p><div class=\"tiles\">${D.colours.map((x) => `<button class=\"tile ${L.col === x.k ? \"on\" : \"\"}\" data-col=\"${x.k}\">${gem({ ...D.look, col: x.k, gold: 0 }, 150)}${x.n}<span>${x.own ? \"Yours\" : x.lv ? `Level ${x.lv}` : num(x.p)}<\/span><\/button>`).join(\"\")}<\/div>${dock}\n<h2>Discipline ${D.stats.Discipline}<\/h2><p class=\"mut small\" style=\"margin:-4px 0 8px\">${next ? `${next.at - D.stats.Discipline} more to ${next.n}. ` : \"You have every reward. \"}It grows when you show up.<\/p><div class=\"card\">${D.rewards.map((r) => `<div class=\"row\"><div><b class=\"${D.stats.Discipline >= r.at ? \"gold\" : \"\"}\">${r.at}: ${r.n}<\/b><span>${esc(r.text)}<\/span><\/div>${D.stats.Discipline >= r.at ? \"✓\" : \"\"}<\/div>`).join(\"\")}${D.dbl ? `<button class=\"btn go big\" ${A({ a: \"dbl\" })}>Use this month's double XP today<\/button>` : \"\"}<\/div><\/div>`;\n}\nconst changed = () => STATS.some((k) => (PTS[k] || 0) !== (D.pts[k] || 0));\n\n// ----- progress -----\nlet yearOn = false, year = \"\";\nfunction yearView(sw) {\n  if (!year) year = D.today.slice(0, 4);\n  const all = Object.keys(D.days).filter((d) => D.days[d].type === \"gym\"), mine = all.filter((d) => d.startsWith(year)), runs = new Set(D.runs.map((r) => r.date)), now = D.today.slice(0, 4), first = Object.keys(D.days).concat(D.runs.map((r) => r.date)).sort()[0] || D.today;\n  const mins = mine.reduce((a, d) => a + D.days[d].minutes, 0), km = Math.round(D.runs.filter((r) => r.date.startsWith(year)).reduce((a, r) => a + r.km, 0) * 10) / 10, prev = D.all - all.length;\n  const maps = MONTH.map((name, i) => { const ym = `${year}-${String(i + 1).padStart(2, \"0\")}`, k = mine.filter((d) => d.startsWith(ym)).length, lead = (wd(`${ym}-01`) + 6) % 7, len = new Date(Date.UTC(+year, i + 1, 0)).getUTCDate(); let c = \"<i><\/i>\".repeat(lead); for (let n = 1; n <= len; n++) { const d = `${ym}-${String(n).padStart(2, \"0\")}`; c += `<u class=\"${D.days[d] && D.days[d].type === \"gym\" ? \"y\" : runs.has(d) ? \"r\" : d > D.today ? \"f\" : \"\"}\"><\/u>`; } return `<button class=\"mini\" data-open=\"${ym}\" ${ym > D.today.slice(0, 7) ? \"disabled\" : \"\"} aria-label=\"${name}, ${pl(k, \"workout\")}\"><span><b>${name.slice(0, 3)}<\/b>${k ? `<b class=\"gold\">${k}<\/b>` : \"\"}<\/span><div>${c}<\/div><\/button>`; }).join(\"\");\n  const top = [...D.prs].sort((a, b) => b.kg - a.kg)[0], cur = year === now;\n  return `<div class=\"wrap\">${sw}<div style=\"display:flex;align-items:center;justify-content:space-between;gap:8px\"><button class=\"btn\" data-y=\"${year - 1}\" aria-label=\"Year before\" ${year <= first.slice(0, 4) ? \"disabled\" : \"\"}>‹<\/button><h1>${year}<\/h1><button class=\"btn\" data-y=\"${+year + 1}\" aria-label=\"Next year\" ${cur ? \"disabled\" : \"\"}>›<\/button><\/div>\n<div style=\"margin:16px 0 8px\"><b class=\"c\" style=\"font-size:25px\">${cur ? `${D.year.n} of ${D.year.of} workouts` : pl(mine.length, \"workout\")}<\/b><\/div>${cur ? `<div class=\"bar\"><u style=\"width:${Math.min(100, (D.year.n / D.year.of) * 100)}%\"><\/u><\/div>` : \"\"}\n<div class=\"minis\">${maps}<\/div><p class=\"mut small\">Tap a month to open it.${prev > 0 && cur ? ` ${pl(prev, \"workout\")} from before the bot have no dates, so they're only in your total.` : \"\"}<\/p>\n<div class=\"card\" style=\"margin-top:14px\">${[[\"All workouts\", num(D.all)], mins ? [\"Time in the gym\", time(mins)] : 0, km ? [\"Running\", `${km} km`] : 0, top ? [`Best lift: ${esc(top.n)}`, `${top.kg} kg`] : 0].filter(Boolean).map(([a, b]) => `<div class=\"row\"><div><b>${a}<\/b><\/div><b class=\"c gold\" style=\"font-size:24px\">${b}<\/b><\/div>`).join(\"\")}<\/div>\n<button class=\"btn go big\" ${A({ a: \"story\", y: year })}>Get this year for my Story<\/button><\/div>`;\n}\nfunction progress() {\n  if (!month) month = D.today.slice(0, 7);\n  const [y, m] = month.split(\"-\").map(Number), lead = (wd(`${month}-01`) + 6) % 7, len = new Date(Date.UTC(y, m, 0)).getUTCDate(), low = add(D.today, -30);\n  let cells = [\"Mon\", \"Tue\", \"Wed\", \"Thu\", \"Fri\", \"Sat\", \"Sun\"].map((x) => `<em>${x}<\/em>`).join(\"\") + \"<i><\/i>\".repeat(lead), n = 0, mins = 0;\n  for (let i = 1; i <= len; i++) { const d = `${month}-${String(i).padStart(2, \"0\")}`, x = D.days[d], r = D.runs.find((q) => q.date === d), g = x && x.type === \"gym\"; if (g) { n++; mins += x.minutes; } const body = `<b>${i}<\/b>${g ? x.muscles.slice(0, 2).map((z) => esc(z).slice(0, 9)).join(\"<br>\") || \"Gym\" : r ? (r.km ? `${r.km} km` : \"Cardio\") : x ? \"Rest\" : \"\"}`, cls = `${g ? \"y\" : r ? \"r\" : \"\"} ${d === D.today ? \"t\" : \"\"}`; cells += d > D.today ? `<u>${body}<\/u>` : `<button class=\"${cls}\" data-day=\"${d}\" aria-label=\"${when(d)}\">${body}<\/button>`; }\n  const km = Math.round(D.runs.filter((r) => r.date.startsWith(month)).reduce((a, r) => a + r.km, 0) * 10) / 10, go = (k) => new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7);\n  const sw = `<div class=\"seg\"><button class=\"${yearOn ? \"\" : \"on\"}\" data-view=\"m\">Month<\/button><button class=\"${yearOn ? \"on\" : \"\"}\" data-view=\"y\">Year<\/button><\/div>`;\n  if (yearOn) return yearView(sw);\n  return `<div class=\"wrap\">${sw}<div style=\"display:flex;align-items:center;justify-content:space-between;gap:8px\"><button class=\"btn\" data-m=\"${go(-1)}\" aria-label=\"Month before\">‹<\/button><h1>${MONTH[m - 1]} ${y}<\/h1><button class=\"btn\" data-m=\"${go(1)}\" aria-label=\"Next month\" ${month >= D.today.slice(0, 7) ? \"disabled\" : \"\"}>›<\/button><\/div>\n<div style=\"margin:16px 0 8px;display:flex;justify-content:space-between\"><b class=\"c\" style=\"font-size:25px\">${n} of ${D.goal} workouts<\/b><span class=\"mut\">${[mins ? time(mins) : \"\", km ? `${km} km` : \"\"].filter(Boolean).join(\", \")}<\/span><\/div><div class=\"bar\" style=\"margin-bottom:14px\"><u style=\"width:${Math.min(100, (n / D.goal) * 100)}%\"><\/u><\/div><div class=\"cal\">${cells}<\/div><p class=\"mut small\" style=\"margin-top:8px\">Tap a day to change it. You can change the last 30 days.<\/p><button class=\"btn go big\" ${A({ a: \"story\", ym: month })}>Get this month for my Story<\/button>\n<h2>${D.today.slice(0, 4)}: ${D.year.n} of ${D.year.of}<\/h2><div class=\"bar\"><u style=\"width:${Math.min(100, (D.year.n / D.year.of) * 100)}%\"><\/u><\/div><p class=\"mut small\" style=\"margin-top:8px\">${num(D.all)} workouts in total<\/p>\n<h2>Records<\/h2><div class=\"card\">${D.prs.length ? D.prs.sort((a, b) => b.kg - a.kg).map((r) => `<div class=\"row\"><div><b>${esc(cap(r.n))}<\/b><span>${/^\\d/.test(r.date) ? nice(r.date) : esc(r.date || \"\")}<\/span><\/div><b class=\"c gold\" style=\"font-size:24px\">${r.kg} kg x ${r.reps}<\/b><\/div>`).join(\"\") : `<p class=\"mut\">Your best lifts show up here.<\/p>`}<button class=\"btn big\" data-lift>Add a lift<\/button><\/div>\n${D.lifts.length ? `<h2>Last lifts<\/h2><div class=\"card\">${[...D.lifts].reverse().slice(0, 6).map((l) => `<div class=\"row\"><div><b>${esc(cap(l.name))} ${l.kg} kg x ${l.reps}<\/b><span>${when(l.date)}<\/span><\/div><button class=\"btn thin\" ${A({ a: \"dellift\", i: l.i })}>Remove<\/button><\/div>`).join(\"\")}<\/div>` : \"\"}\n${D.runOn ? `<h2>Runs and cardio<\/h2><div class=\"card\">${[...D.runs].reverse().slice(0, 6).map((r) => `<div class=\"row\"><div><b>${r.km ? `${r.km} km` : \"Cardio\"}, ${time(r.min)}<\/b><span>${when(r.date)}${r.km ? `, ${Math.floor(r.min / r.km)}:${String(Math.floor(((r.min / r.km) % 1) * 60)).padStart(2, \"0\")} per km` : \"\"}<\/span><\/div><button class=\"btn thin\" ${A({ a: \"delrun\", i: r.i })}>Remove<\/button><\/div>`).join(\"\") || `<p class=\"mut\">Run on the street or a treadmill, both count.<\/p>`}<button class=\"btn big\" data-run>Add a run<\/button><\/div>` : \"\"}<\/div>`;\n}\n\n// ----- shop -----\nfunction shop() {\n  if (!D.shop) return `<div class=\"wrap\"><h1>Shop<\/h1><p class=\"mut\" style=\"margin-top:12px\">The shop is closed for you right now.<\/p><\/div>`;\n  const g = D.reward, on = g ? Math.min(30, Math.floor((30 * D.coins) / g.price)) : 0, short = D.price.shield - D.coins;\n  return `<div class=\"wrap\"><div style=\"display:flex;justify-content:space-between;align-items:baseline\"><h1>Shop<\/h1><b class=\"c gold\" style=\"font-size:30px\">${num(D.coins)} coins<\/b><\/div><p class=\"mut\" style=\"margin-top:8px\">A workout or run pays 100, a challenge pays 50. XP is never for sale.<\/p>\n${D.undo.length ? `<div class=\"card\" style=\"margin-top:16px\"><h3>Changed your mind?<\/h3><p class=\"mut small\">You can undo a purchase for one day.<\/p>${D.undo.map((u) => `<div class=\"row\"><div><b>${esc(u.what)}<\/b><span>${num(u.n)} coins<\/span><\/div><button class=\"btn\" ${A({ a: \"unbuy\", id: u.id })}>Give back<\/button><\/div>`).join(\"\")}<\/div>` : \"\"}\n<h2>Crystal colours<\/h2><div class=\"tiles\">${D.colours.filter((c) => !c.own).slice(0, 8).map((c) => `<button class=\"tile\" data-col=\"${c.k}\">${gem({ ...D.look, col: c.k, gold: 0 }, 150)}${c.n}<span>${c.lv ? `Level ${c.lv}` : num(c.p)}<\/span><\/button>`).join(\"\") || `<p class=\"mut\" style=\"grid-column:1/-1\">You own every colour.<\/p>`}<\/div>\n<h2>My own reward<\/h2><div class=\"card\">${g ? `<h3>${esc(g.name)}<\/h3><div class=\"coins\">${Array.from({ length: 30 }, (_, i) => `<i class=\"${i < on ? \"on\" : \"\"}\"><\/i>`).join(\"\")}<\/div><p>${num(Math.min(D.coins, g.price))} of ${num(g.price)} coins${D.coins >= g.price ? \"\" : `, about ${pl(Math.ceil((g.price - D.coins) / 100), \"workout\")} left`}<\/p>${D.coins >= g.price ? `<button class=\"btn go big\" data-claim>I bought it for myself<\/button>` : \"\"}<div class=\"two\"><button class=\"btn\" data-goal>Change<\/button><button class=\"btn\" ${A({ a: \"goal\", name: null })}>Remove<\/button><\/div>` : `<p>Pick something real, like new gloves. When you have the coins, you go and buy it for yourself.<\/p><button class=\"btn go big\" data-goal>Choose my reward<\/button>`}<\/div>\n<h2>Help<\/h2><div class=\"card\"><div class=\"row\"><div><b>Streak shield<\/b><span>Covers one empty week. You have ${D.shields}<\/span><\/div><button class=\"btn ${D.shieldUsed || short > 0 ? \"\" : \"go\"}\" ${A({ a: \"shield\" })} ${D.shieldUsed || short > 0 ? \"disabled\" : \"\"}>${D.shieldUsed ? \"Next month\" : num(D.price.shield)}<\/button><\/div><\/div>\n<h2>Challenge a friend<\/h2><div class=\"card\">${D.friends.length ? D.friends.map((f) => `<div class=\"row\"><div><b>${esc(f.name)}<\/b><span>${f.can ? \"Gets a surprise challenge\" : \"Doesn't want challenges now\"}<\/span><\/div><button class=\"btn\" data-sendch=\"${f.id}\" ${f.can && D.coins >= D.price.challenge ? \"\" : \"disabled\"}>${D.price.challenge ? num(D.price.challenge) : \"Free\"}<\/button><\/div>`).join(\"\") : `<p class=\"mut\">Add a friend first.<\/p><button class=\"btn big\" data-t=\"me\">Go to friends<\/button>`}<\/div><\/div>`;\n}\n\n// ----- me -----\nfunction me() {\n  const s = D.set, sw = (k, t, x) => `<div class=\"row\"><div><b>${t}<\/b><span>${x}<\/span><\/div><button class=\"sw ${s[k] ? \"on\" : \"\"}\" role=\"switch\" aria-checked=\"${s[k]}\" aria-label=\"${t}\" ${A({ a: \"set\", k, v: !s[k] })}><\/button><\/div>`;\n  const board = [{ name: \"You\", month: Object.keys(D.days).filter((x) => x.startsWith(D.today.slice(0, 7)) && D.days[x].type === \"gym\").length, me: true, look: D.look, level: D.level }, ...D.friends.filter((f) => f.open)].sort((a, b) => b.month - a.month), hid = D.friends.filter((f) => !f.open);\n  const hours = [[10, 20, \"10 to 20\"], [7, 12, \"Morning\"], [12, 17, \"Daytime\"], [17, 22, \"Evening\"]];\n  return `<div class=\"wrap\"><h1>${esc(D.me.name)}<\/h1>${D.me.admin ? `<button class=\"btn big\" data-admin>Open admin<\/button>` : \"\"}\n<h2>Friends this month<\/h2><div class=\"card\">${board.map((f, i) => `<${f.me ? \"div\" : `button data-friend=\"${f.id}\"`} class=\"row\">${gem(f.look, 130)}<div><b>${i + 1}. ${esc(f.name)}<\/b><span>Level ${f.level}<\/span><\/div><b class=\"c gold\" style=\"font-size:22px\">${pl(f.month, \"workout\")}<\/b><\/${f.me ? \"div\" : \"button\"}>`).join(\"\")}${hid.map((f) => `<button class=\"row\" data-friend=\"${f.id}\">${gem(f.look, 130)}<div><b>${esc(f.name)}<\/b><span>Keeps their training private<\/span><\/div><\/button>`).join(\"\")}<\/div>\n<div class=\"card\"><h3>Add a friend<\/h3><p class=\"mut small\">Your code is <b style=\"color:var(--txt);letter-spacing:.06em\">${esc(D.code)}<\/b>. Send it to them, or type theirs.<\/p><div class=\"two\"><button class=\"btn\" data-copy>Copy my code<\/button><\/div><div style=\"display:flex;gap:8px;margin-top:10px\"><input class=\"in\" id=\"code\" maxlength=\"12\" autocapitalize=\"characters\" autocomplete=\"off\" placeholder=\"Their code\" aria-label=\"Friend's code\" value=\"${esc(drafts.code)}\"><button class=\"btn go\" data-addf>Add<\/button><\/div><\/div>\n<h2>My plan<\/h2><div class=\"card\"><div class=\"mut small\">Workouts a month<\/div><div class=\"step\" style=\"margin:8px 0 16px\"><button data-goalstep=\"-1\" aria-label=\"One fewer\" ${s.goal > 1 ? \"\" : \"disabled\"}>−<\/button><b>${s.goal}<\/b><button data-goalstep=\"1\" aria-label=\"One more\" ${s.goal < 31 ? \"\" : \"disabled\"}>+<\/button><\/div><div class=\"mut small\" style=\"margin-bottom:8px\">My training days. I only remind you on these<\/div><div class=\"chips\">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<button class=\"chip ${s.gymDays.includes(d) ? \"on\" : \"\"}\" data-gd=\"${d}\" aria-pressed=\"${s.gymDays.includes(d)}\">${DAY[d]}<\/button>`).join(\"\")}<\/div><\/div>\n<h2>Take a break<\/h2><div class=\"card\">${D.rest ? `<p>You're on a break until ${nice(D.rest)}. Your streak is safe.<\/p><button class=\"btn go big\" ${A({ a: \"break\", days: 0 })}>I'm back<\/button>` : `<p>Sick, injured, travelling or just tired? The bot stays quiet, and your streak stays safe.<\/p><div class=\"chips\" style=\"margin-top:12px\">${[[3, \"3 days\"], [7, \"1 week\"], [14, \"2 weeks\"], [30, \"1 month\"], [90, \"3 months\"]].map(([n, t]) => `<button class=\"chip\" ${A({ a: \"break\", days: n })}>${t}<\/button>`).join(\"\")}<\/div>`}<\/div>\n<h2>Messages I want<\/h2><div class=\"card\">${sw(\"morning\", \"Morning idea\", \"What to train, on your training days\")}${sw(\"nudges\", \"Friend trained\", \"When a friend trains before you\")}${sw(\"weekly\", \"Sunday report\", \"Your week in one message\")}${sw(\"challenges\", \"Sudden challenges\", \"About 5 days a week\")}${s.challenges ? `<div style=\"padding-top:12px\"><div class=\"mut small\" style=\"margin-bottom:8px\">Only between these hours<\/div><div class=\"chips\">${hours.map(([a, b, t]) => `<button class=\"chip ${s.chFrom === a && s.chTo === b ? \"on\" : \"\"}\" ${A({ a: \"set\", k: \"hours\", v: [a, b] })}>${t}<\/button>`).join(\"\")}<\/div><\/div>` : \"\"}<\/div>\n<h2>What others see<\/h2><div class=\"card\">${sw(\"shareDays\", \"Friends see my training\", \"Level, calendar and the friends list\")}${s.shareDays ? sw(\"sharePrs\", \"Friends see my records\", \"Your best lifts\") : \"\"}<p class=\"mut small\" style=\"padding-top:12px\">Perfecto runs the bot. His admin app shows your training days, level, coins and challenge times. It doesn't show your weights, body weight, photos or run distances. Only a lift that looks like a typing mistake shows up there.<\/p><\/div>\n<h2>Ask Perfecto<\/h2><div class=\"card\"><textarea class=\"in\" id=\"ask\" maxlength=\"1000\" aria-label=\"Question\" placeholder=\"A question, an idea or a problem\">${esc(drafts.ask)}<\/textarea><button class=\"btn big\" data-ask>Send<\/button><\/div>\n<h2>My data<\/h2><div class=\"card\"><p class=\"mut\">It belongs to you.<\/p><button class=\"btn big\" ${A({ a: \"export\" })}>Send me everything as a file<\/button>${D.me.admin ? \"\" : `<button class=\"btn bad big\" data-erase>Delete my account<\/button>`}<\/div><\/div>`;\n}\n\n// ----- pop-ups -----\nfunction daySheet(date) {\n  const x = D.days[date], runs = D.runs.filter((r) => r.date === date), lifts = D.lifts.filter((r) => r.date === date), open = date >= add(D.today, -30);\n  const st = { date, muscles: x && x.type === \"gym\" ? [...x.muscles] : [], place: x && x.type === \"gym\" ? x.place : D.place, minutes: x ? x.minutes || \"\" : \"\" };\n  const e = sheet(\"\"); E = st; const box = e.firstChild;\n  const all = [...new Set([...D.muscles, ...st.muscles])], places = [...new Set([...D.places, st.place].filter(Boolean))];\n  E.paint = () => {\n    box.innerHTML = `<h2>${when(date)}<\/h2>${x ? \"\" : `<p class=\"mut\">Nothing saved yet.<\/p>`}${open ? `<h4>What did you train?<\/h4><div class=\"chips\">${all.map((m) => `<button class=\"chip ${st.muscles.includes(m) ? \"on\" : \"\"}\" data-mu=\"${esc(m)}\" aria-pressed=\"${st.muscles.includes(m)}\">${esc(m)}<\/button>`).join(\"\")}<\/div><h4>Where? (optional)<\/h4><div class=\"chips\">${places.map((m) => `<button class=\"chip ${st.place === m ? \"on\" : \"\"}\" data-place=\"${esc(m)}\">${esc(m)}<\/button>`).join(\"\")}<\/div><input class=\"in\" id=\"place\" maxlength=\"30\" style=\"margin-top:8px\" placeholder=\"Another place\" aria-label=\"Another place\" value=\"${places.includes(st.place) ? \"\" : esc(st.place)}\"><h4>Minutes (optional)<\/h4><input class=\"in\" id=\"mins\" inputmode=\"numeric\" maxlength=\"3\" aria-label=\"Minutes\" value=\"${st.minutes || \"\"}\">\n<button class=\"btn go big\" data-saveday>${x && x.type === \"gym\" ? \"Save changes\" : \"Save workout\"}<\/button><div class=\"two\">${x && x.type === \"rest\" ? \"\" : `<button class=\"btn\" data-dayact=\"rest\">Rest day<\/button>`}${x ? `<button class=\"btn\" data-dayact=\"clear\">Clear this day<\/button>` : \"\"}<button class=\"btn thin\" data-close>Close<\/button><\/div>` : `<p style=\"margin:10px 0\">${x ? (x.type === \"gym\" ? esc(x.muscles.join(\", \") || \"Workout\") : \"Rest day\") : \"\"}<\/p><p class=\"mut small\">Only the last 30 days can be changed.<\/p><button class=\"btn big\" data-close>Close<\/button>`}\n${runs.map((r) => `<div class=\"row\"><div><b>${r.km ? `${r.km} km` : \"Cardio\"}, ${time(r.min)}<\/b><\/div><button class=\"btn thin\" ${A({ a: \"delrun\", i: r.i })}>Remove<\/button><\/div>`).join(\"\")}${lifts.map((l) => `<div class=\"row\"><div><b>${esc(cap(l.name))} ${l.kg} kg x ${l.reps}<\/b><\/div><button class=\"btn thin\" ${A({ a: \"dellift\", i: l.i })}>Remove<\/button><\/div>`).join(\"\")}`;\n  };\n  E.paint();\n}\nconst dates = (d) => `<h4>When?<\/h4><div class=\"chips\">${[0, 1, 2].map((n) => { const x = add(D.today, -n); return `<button class=\"chip ${d === x ? \"on\" : \"\"}\" data-date=\"${x}\">${when(x)}<\/button>`; }).join(\"\")}<\/div>`;\nfunction runSheet() { const e = sheet(\"\"); E = { date: D.today, km: \"\", min: \"\" }; E.paint = () => { e.firstChild.innerHTML = `<h2>Add a run<\/h2><p class=\"mut\">For a treadmill, bike or other cardio, the minutes are enough.<\/p><h4>Kilometres (optional)<\/h4><input class=\"in\" id=\"km\" inputmode=\"decimal\" maxlength=\"6\" placeholder=\"5\" aria-label=\"Kilometres\" value=\"${esc(E.km)}\"><h4>Minutes<\/h4><input class=\"in\" id=\"rmin\" inputmode=\"decimal\" maxlength=\"6\" placeholder=\"28\" aria-label=\"Minutes\" value=\"${esc(E.min)}\">${dates(E.date)}<button class=\"btn go big\" data-saverun>Save run<\/button><button class=\"btn big thin\" data-close>Close<\/button>`; }; E.paint(); }\nfunction liftSheet() { const last = D.lifts[D.lifts.length - 1], names = [...new Set([...D.lifts].reverse().map((l) => l.name).concat(D.prs.map((p) => p.n), [\"bench\", \"squat\", \"deadlift\"]))].slice(0, 7), e = sheet(\"\"); const was = (n) => [...D.lifts].reverse().find((l) => l.name === n); E = { date: D.today, name: last ? last.name : \"bench\", kg: last ? last.kg : 20, reps: last ? last.reps : 8, was };\n  E.paint = () => { const w = was(E.name); e.firstChild.innerHTML = `<h2>Add a lift<\/h2><div class=\"chips\" style=\"margin-top:12px\">${names.map((n) => `<button class=\"chip ${E.name === n ? \"on\" : \"\"}\" data-ln=\"${esc(n)}\">${esc(cap(n))}<\/button>`).join(\"\")}<\/div><input class=\"in\" id=\"lname\" maxlength=\"30\" style=\"margin-top:8px\" placeholder=\"Another lift\" aria-label=\"Another lift\" value=\"${names.includes(E.name) ? \"\" : esc(E.name)}\">${w ? `<p class=\"mut small\" style=\"margin-top:8px\">Last time: ${w.kg} kg x ${w.reps}<\/p>` : \"\"}<h4>Weight in kg<\/h4><div class=\"step\"><button data-kg=\"-2.5\" aria-label=\"2.5 kg less\">−<\/button><input class=\"in c\" id=\"lkg\" inputmode=\"decimal\" aria-label=\"Weight in kg\" style=\"text-align:center;font-weight:800;font-size:34px\" value=\"${E.kg}\"><button data-kg=\"2.5\" aria-label=\"2.5 kg more\">+<\/button><\/div><h4>Reps<\/h4><div class=\"step\"><button data-reps=\"-1\" aria-label=\"One rep less\">−<\/button><input class=\"in c\" id=\"lreps\" inputmode=\"numeric\" aria-label=\"Reps\" style=\"text-align:center;font-weight:800;font-size:34px\" value=\"${E.reps}\"><button data-reps=\"1\" aria-label=\"One rep more\">+<\/button><\/div>${dates(E.date)}<button class=\"btn go big\" data-savelift>Save lift<\/button><button class=\"btn big thin\" data-close>Close<\/button>`; }; E.paint(); }\nfunction friendSheet(id) { const f = D.friends.find((x) => x.id === id), ym = D.today.slice(0, 7); sheet(`<div style=\"display:flex;align-items:center;gap:12px\"><div style=\"flex:1\"><h2>${esc(f.name)}<\/h2><p class=\"mut\">${f.open ? `Level ${f.level}, ${pl(f.month, \"workout\")} this month` : \"Keeps their training private\"}<\/p><\/div>${gem(f.look, 170, 'style=\"width:92px;height:92px\"')}<\/div>${f.open && f.days.length ? `<h4>Trained in ${MONTH[+ym.slice(5) - 1]}<\/h4><p>${f.days.map((d) => +d.slice(8)).join(\", \")}<\/p>` : \"\"}${f.prs.length ? `<h4>Records<\/h4>${f.prs.map((p) => `<div>${esc(cap(p.n))}: ${p.kg} kg x ${p.reps}<\/div>`).join(\"\")}` : \"\"}<button class=\"btn big\" data-delf=\"${id}\">Remove friend<\/button><button class=\"btn big thin\" data-close>Close<\/button>`); }\nfunction sure(title, text, yes, act, bad) { const e = sheet(`<h2>${esc(title)}<\/h2><p class=\"mut\">${esc(text)}<\/p><button class=\"btn big ${bad ? \"bad\" : \"go\"}\" data-yes>${esc(yes)}<\/button><button class=\"btn big thin\" data-close>Cancel<\/button>`); e.querySelector(\"[data-yes]\").onclick = (x) => { x.stopPropagation(); close(); act(); }; }\n\n// ----- draw and taps -----\nconst ICON = { today: '<path d=\"M12 3l8 9-8 9-8-9z\"/><path d=\"M9 12l2.500 2.500L15.500 10\"/>', crystal: '<path d=\"M7 4h10l4 6-9 11L3 10z\"/><path d=\"M3 10h18M9 10l3 11 3-11-3-6z\"/>', progress: '<path d=\"M4 6h16v14H4zM4 10.500h16M8.500 3v4M15.500 3v4\"/>', shop: '<path d=\"M4 8h16l-1.200 12H5.200zM8.500 8V6.500a3.500 3.500 0 017 0V8\"/>', me: '<circle cx=\"12\" cy=\"8\" r=\"4\"/><path d=\"M4.500 20.500c.7-4.300 3.600-6.500 7.500-6.500s6.800 2.200 7.500 6.500\"/>' };\nlet last = \"\";\nfunction draw(keep) {\n  const y = scrollY, f = document.activeElement && document.activeElement.id;\n  document.documentElement.style.setProperty(\"--hue\", HUE[D.look.col]);\n  $(\"#app\").innerHTML = ({ today, crystal, progress, shop, me })[tab]() + `<nav class=\"tabs\"><div>${[[\"today\", \"Today\"], [\"crystal\", \"Crystal\"], [\"progress\", \"Progress\"], [\"shop\", \"Shop\"], [\"me\", \"Me\"]].map(([k, t]) => `<button class=\"${tab === k ? \"on\" : \"\"}\" data-t=\"${k}\" ${tab === k ? 'aria-current=\"page\"' : \"\"}><svg viewBox=\"0 0 24 24\">${ICON[k]}<\/svg>${t}<\/button>`).join(\"\")}<\/div><\/nav>`;\n  scrollTo(0, keep || last === tab ? y : 0); last = tab; if (f && $(\"#\" + f)) $(\"#\" + f).focus({ preventScroll: true });\n  tick(); bb(); setTimeout(work, 24);\n}\nfunction tick() { const c = $(\"#clock\"); if (!c || !start) return; const s = Math.max(0, Math.floor((Date.now() - start) / 1000)), n = +c.dataset.n, v = n ? Math.max(0, n - s) : s; c.textContent = `${Math.floor(v / 60)}:${String(v % 60).padStart(2, \"0\")}`; }\nsetInterval(tick, 500);\nfunction back() { if ($(\".shade\")) return close(); if (TRY) { TRY = null; return draw(true); } tab = \"today\"; draw(); }\nconst val = (q) => ($(q) ? $(q).value.trim().replace(\",\", \".\") : \"\");\n\ndocument.addEventListener(\"input\", (e) => {\n  const t = e.target;\n  if (t.id === \"ask\" || t.id === \"code\") drafts[t.id] = t.value;\n  if (!E) return;\n  if (t.id === \"place\") { E.place = t.value; $$(\"[data-place].on\").forEach((x) => x.classList.remove(\"on\")); }\n  if (t.id === \"mins\") E.minutes = t.value.replace(/\\D/g, \"\");\n  if (t.id === \"km\") E.km = t.value; if (t.id === \"rmin\") E.min = t.value;\n  if (t.id === \"lname\") { E.name = t.value; $$(\"[data-ln].on\").forEach((x) => x.classList.remove(\"on\")); }\n  if (t.id === \"lkg\") E.kg = t.value; if (t.id === \"lreps\") E.reps = t.value;\n});\ndocument.addEventListener(\"click\", async (e) => {\n  if (e.target.classList.contains(\"shade\")) return close();\n  const b = e.target.closest(\"button\"); if (!b || b.disabled || busy || !D) return; const d = b.dataset;\n  if (\"close\" in d) return close();\n  if (d.a) { const act = JSON.parse(d.a); if ($(\".shade\")) close(); $$(\".toast\").forEach((x) => x.remove()); if (act.a === \"ch-start\") start = 0; const r = await call(act); if (!r) return; if (act.a === \"ch-start\") C = null; if (r.fast !== undefined) return fast(r.fast); if ((act.a === \"wear\" || act.a === \"buy\") && !r.error) { TRY = null; draw(true); } return; }\n  if (d.t) { close(); TRY = null; PTS = { ...D.pts }; tab = d.t; return draw(); }\n  if (d.day) return daySheet(d.day);\n  if (\"run\" in d) return runSheet();\n  if (\"lift\" in d) return liftSheet();\n  if (E && d.mu) { E.muscles = E.muscles.includes(d.mu) ? E.muscles.filter((x) => x !== d.mu) : [...E.muscles, d.mu]; return E.paint(); }\n  if (E && d.place) { E.place = E.place === d.place ? \"\" : d.place; return E.paint(); }\n  if (E && d.date) { E.date = d.date; return E.paint(); }\n  if (E && d.ln) { E.name = d.ln; const w = E.was(d.ln); if (w) { E.kg = w.kg; E.reps = w.reps; } return E.paint(); }\n  if (E && d.kg) { E.kg = Math.max(0, Math.round(((+String(E.kg).replace(\",\", \".\") || 0) + +d.kg) * 100) / 100); return E.paint(); }\n  if (E && d.reps) { E.reps = Math.max(1, (+E.reps || 0) + +d.reps); return E.paint(); }\n  if (\"saveday\" in d) { const x = E; close(); return call({ a: \"day\", date: x.date, info: { type: \"gym\", muscles: x.muscles, place: x.place, minutes: +x.minutes || 0 } }); }\n  if (d.dayact) { const x = E.date; close(); return call({ a: \"day\", date: x, info: d.dayact === \"rest\" ? { type: \"rest\" } : null }); }\n  if (\"saverun\" in d) { const x = { a: \"run\", km: val(\"#km\"), min: val(\"#rmin\"), date: E.date }; if (!(+x.min > 0)) return toast(\"Write the minutes.\", null, true); const r = await call(x); if (r && !r.error) $$(\".shade\").forEach((q) => q.remove()); return; }\n  if (\"savelift\" in d) { const x = { a: \"lift\", name: E.name, kg: val(\"#lkg\"), reps: val(\"#lreps\"), date: E.date }, r = await call(x); if (r && !r.error) $$(\".shade\").forEach((q) => q.remove()); return; }\n  if (d.ex) { C = { ex: d.ex, n: exOf(d.ex).n0 }; return draw(true); }\n  if (d.n && C) { const h = exOf(C.ex).hold; C.n = Math.min(h ? 300 : 100, Math.max(h ? 10 : 5, C.n + +d.n)); return draw(true); }\n  if (d.pt) { const [k, v] = d.pt.split(\",\"); PTS[k] = Math.max(0, (PTS[k] || 0) + +v); return draw(true); }\n  if (\"ptback\" in d) { PTS = { ...D.pts }; return draw(true); }\n  if (\"ptzero\" in d) { PTS = {}; return draw(true); }\n  if (d.kind || d.col) { $$(\".toast\").forEach((x) => x.remove()); TRY = { kind: d.kind || (TRY ? TRY.kind : D.look.kind), col: d.col || (TRY ? TRY.col : D.look.col) }; const jump = tab !== \"crystal\"; tab = \"crystal\"; return draw(!jump); }\n  if (\"mine\" in d) { TRY = null; return draw(true); }\n  if (d.view) { yearOn = d.view === \"y\"; draw(true); return scrollTo(0, 0); }\n  if (d.open) { month = d.open; yearOn = false; draw(true); return scrollTo(0, 0); }\n  if (d.y) { year = d.y; return draw(true); }\n  if (d.m) { month = d.m; return draw(true); }\n  if (\"goal\" in d) { const g = D.reward; const s = sheet(`<h2>My own reward<\/h2><p class=\"mut\">Something real you'll buy for yourself. A workout is 100 coins.<\/p><h4>What is it?<\/h4><input class=\"in\" id=\"rn\" maxlength=\"40\" placeholder=\"New lifting gloves\" aria-label=\"Reward\" value=\"${g ? esc(g.name) : \"\"}\"><h4>Price in coins<\/h4><input class=\"in\" id=\"rp\" inputmode=\"numeric\" maxlength=\"6\" placeholder=\"3000\" aria-label=\"Price in coins\" value=\"${g ? g.price : \"\"}\"><button class=\"btn go big\" data-savegoal>Save<\/button><button class=\"btn big thin\" data-close>Close<\/button>`); return s; }\n  if (\"savegoal\" in d) { const r = await call({ a: \"goal\", name: $(\"#rn\").value, price: $(\"#rp\").value.replace(/\\D/g, \"\") }); if (r && !r.error) $$(\".shade\").forEach((q) => q.remove()); return; }\n  if (\"claim\" in d) return sure(\"Did you buy it?\", `${D.reward.name} for ${num(D.reward.price)} coins. This one can't be undone.`, \"Yes, I bought it\", () => call({ a: \"claim\" }));\n  if (d.sendch) { const f = D.friends.find((x) => x.id === +d.sendch); return sure(`Challenge ${f.name}?`, `${D.price.challenge ? `${num(D.price.challenge)} coins, ${num(D.coins - D.price.challenge)} left after.` : \"It's free for you.\"} They get it right away, so it can't be undone. They can always skip it.`, \"Send challenge\", () => call({ a: \"sendch\", id: f.id })); }\n  if (d.friend) return friendSheet(+d.friend);\n  if (d.delf) { const f = D.friends.find((x) => x.id === +d.delf); return sure(`Remove ${f.name}?`, \"You both stop seeing each other's training. They don't get a message. You can add each other again with a code.\", \"Remove friend\", () => call({ a: \"delfriend\", id: f.id }), true); }\n  if (\"copy\" in d) { try { await navigator.clipboard.writeText(D.code); toast(\"Code copied\"); } catch { toast(`Your code is ${D.code}`); } return; }\n  if (\"addf\" in d) { const r = await call({ a: \"addfriend\", code: drafts.code }); if (r && !r.error) { drafts.code = \"\"; draw(true); } return; }\n  if (d.goalstep) { D.set.goal = D.goal = Math.min(31, Math.max(1, D.set.goal + +d.goalstep)); draw(true); return soon({ a: \"set\", k: \"goal\", v: D.set.goal }); }\n  if (d.gd) { const n = +d.gd, s = D.set.gymDays; D.set.gymDays = s.includes(n) ? s.filter((x) => x !== n) : [...s, n]; draw(true); return soon({ a: \"set\", k: \"gymDays\", v: D.set.gymDays }); }\n  if (\"ask\" in d) { if (!drafts.ask.trim()) return toast(\"Write something first.\", null, true); const r = await call({ a: \"ask\", text: drafts.ask }); if (r && !r.error) { drafts.ask = \"\"; draw(true); } return; }\n  if (\"admin\" in d) { location.href = \"app\" + location.hash; return; }\n  if (\"erase\" in d) { sheet(`<h2>Delete my account<\/h2><p class=\"mut\">This removes your workouts, records, runs, photos list, friends, level and coins. It can't be undone.<\/p><p style=\"margin-top:10px\">Only tired of messages? <b>Take a break<\/b> keeps everything.<\/p><button class=\"btn big\" ${A({ a: \"export\" })}>First send me my data<\/button><h4>Type DELETE to confirm<\/h4><input class=\"in\" id=\"word\" autocomplete=\"off\" autocapitalize=\"characters\" aria-label=\"Type DELETE\"><button class=\"btn bad big\" data-reallyerase>Delete everything<\/button><button class=\"btn big thin\" data-close>Keep my account<\/button>`); return; }\n  if (\"reallyerase\" in d) { const w = $(\"#word\").value.trim(); if (w !== \"DELETE\") return toast(\"Type DELETE to confirm.\", null, true); return call({ a: \"erase\", word: w }); }\n});\nfunction fast(sec) { const n = D.ch.now; sheet(`<h2>${n.n} ${exName(n.ex)} in ${pl(sec, \"second\")}?<\/h2><p class=\"mut\">That's very fast. What happened?<\/p><button class=\"btn go big\" ${A({ a: \"ch-start\", ex: n.ex, n: n.n, count: true })}>Not yet, let me do them now<\/button><button class=\"btn big\" ${A({ a: \"ch-first\" })}>I did them before I tapped<\/button><button class=\"btn big thin\" ${A({ a: \"ch-skip\" })}>Stop<\/button>`); }\nif (tg) { tg.ready(); tg.expand(); try { tg.setHeaderColor(\"#071311\"); tg.setBackgroundColor(\"#071311\"); if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch {} tg.BackButton && tg.BackButton.onClick(back); }\ncall({ a: \"home\" });\n<\/script><\/body><\/html>\n";

// The admin app page (readable copy: gym_admin_app.html).
const APP_HTML = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n<title>Gym admin<\/title>\n<script src=\"https://telegram.org/js/telegram-web-app.js\"><\/script>\n<link href=\"https://fonts.googleapis.com/css2?family=Saira+Condensed:wght@600;700;800&family=Saira+Semi+Condensed:wght@400;500;600&display=swap\" rel=\"stylesheet\">\n<style>\n:root{--ink:#0B2A22;--mut:#4C6A60;--bg:#EDF3EE;--card:#fff;--line:#CFDDD4;--green:#177A5C;--deep:#071311;--gold:#F2C14E;--red:#B5371B;--soft:#DCE7E0;--bot:max(var(--tg-safe-area-inset-bottom,0px),env(safe-area-inset-bottom,0px))}\n*{box-sizing:border-box;margin:0;-webkit-tap-highlight-color:transparent}\nhtml,body{background:var(--bg)}body{color:var(--ink);font:400 17px/1.4 'Saira Semi Condensed',system-ui,sans-serif;padding-bottom:calc(84px + var(--bot));min-height:100vh}\nbutton,input,textarea{font:inherit;color:inherit;border:0;background:none;border-radius:0}button{cursor:pointer;text-align:inherit}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid var(--green);outline-offset:2px}\nh1,h2,h3,.c{font-family:'Saira Condensed',system-ui,sans-serif}h1{font-weight:800;font-size:38px;line-height:1}h2{font-weight:700;font-size:24px;line-height:1.1;margin:26px 0 10px}\n.wrap{max-width:560px;margin:0 auto;padding:0 16px}.mut{color:var(--mut)}.small{font-size:15px}\n.hero{background:var(--deep);color:#EEF7F0;padding:calc(20px + var(--tg-content-safe-area-inset-top,0px)) 0 16px}.hero .mut{color:#9CBBAE}\n.wall{display:flex;gap:4px;overflow-x:auto;margin:14px -16px 0;padding:0 12px;scrollbar-width:none}.wall::-webkit-scrollbar{display:none}\n.wall button{flex:0 0 82px;text-align:center;font-size:14px;color:#C2DDD0;position:relative;padding-bottom:4px}.wall img{width:78px;height:78px;display:block;margin:0 auto}.wall .off img{filter:grayscale(1) brightness(.6)}\n.dot{position:absolute;right:12px;top:6px;width:11px;height:11px;border-radius:50%;background:#FF5A36}\n.nums{display:grid;grid-template-columns:repeat(4,1fr);background:var(--card);border-bottom:1px solid var(--line)}.nums button{padding:14px 4px 12px 12px;min-width:0}.nums button+button{border-left:1px solid var(--line)}.nums b{display:block;font:800 36px/1 'Saira Condensed',system-ui,sans-serif}.nums span{font-size:15px;color:var(--mut);white-space:nowrap}\n.row{display:flex;align-items:center;gap:12px;width:100%;padding:12px 0;border-bottom:1px solid var(--line)}.row>div{flex:1;min-width:0}.row b{display:block;font:700 21px/1.15 'Saira Condensed',system-ui,sans-serif}.row span{display:block;font-size:15px;line-height:1.3;color:var(--mut)}.row img{width:54px;height:54px;flex:none}\n.btn{background:var(--green);color:#fff;font-weight:600;border-radius:12px;min-height:44px;padding:9px 16px;text-align:center;white-space:nowrap}.btn.alt{background:var(--soft);color:var(--ink)}.btn.bad{background:#F6D3C8;color:#7A1F0B}.btn.big{display:block;width:100%;min-height:54px;font-size:19px;white-space:normal;margin-top:14px}.btn:disabled{background:var(--soft);color:#5F7A70}\n.chips{display:flex;flex-wrap:wrap;gap:8px}.chip{background:var(--card);border:1.5px solid var(--line);border-radius:12px;min-height:44px;padding:8px 13px;font-weight:500}.chip.on{background:var(--ink);border-color:var(--ink);color:#fff}\n.chip i{display:inline-block;width:14px;height:14px;transform:rotate(45deg);margin:0 9px 0 3px;vertical-align:-1px}\n.in{width:100%;background:var(--card);border:1.5px solid var(--line);border-radius:12px;padding:11px 14px;min-height:48px;font-size:17px}textarea.in{min-height:88px;resize:vertical;display:block}\n.bars{display:grid;grid-template-columns:repeat(14,1fr);gap:5px;align-items:end;height:110px}.bars div{text-align:center;font-size:12px;color:var(--mut)}.bars u{display:block;border-radius:5px;background:#A9CDBC;margin-bottom:4px}.bars .w u{background:var(--green)}.bars .t u{background:#E0A526}.bars b{font:700 16px/1.1 'Saira Condensed',sans-serif;color:var(--ink);display:block}\n.sw{position:relative;flex:none;width:52px;height:32px;border-radius:16px;background:#B4C6BC;transition:background .15s}.sw:after{content:\"\";position:absolute;left:3px;top:3px;width:26px;height:26px;border-radius:50%;background:#fff;transition:transform .15s}.sw.on{background:var(--green)}.sw.on:after{transform:translateX(20px)}\n.cal{display:grid;grid-template-columns:repeat(7,1fr);gap:5px;text-align:center}.cal em{font-style:normal;font-size:13px;color:var(--mut)}.cal button,.cal u{display:block;text-decoration:none;font:600 17px/40px 'Saira Condensed',sans-serif;height:40px;border-radius:8px;background:var(--soft);color:#5F7A70;text-align:center;width:100%}.cal .y{background:var(--green);color:#fff}.cal .r{background:#154F6B;color:#fff}.cal .f{background:none;color:#93ABA0}.cal .td{box-shadow:inset 0 0 0 2.5px var(--ink)}\n.tabs{position:fixed;left:0;right:0;bottom:0;background:var(--card);border-top:1px solid var(--line);padding-bottom:var(--bot);z-index:5}.tabs div{max-width:560px;margin:0 auto;display:grid;grid-template-columns:repeat(4,1fr)}.tabs button{padding:9px 0 8px;text-align:center;font-size:14px;font-weight:500;color:var(--mut)}.tabs svg{display:block;margin:0 auto 1px;width:25px;height:25px;fill:none;stroke:currentColor;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.tabs .on{color:var(--green);font-weight:600}\n.shade{position:fixed;inset:0;background:#071311b0;z-index:9;display:flex;align-items:flex-end}.sheet{background:var(--bg);width:100%;max-width:560px;margin:0 auto;border-radius:20px 20px 0 0;padding:24px 18px calc(18px + var(--bot))}.sheet h2{margin:0 0 8px;font-size:28px}.sheet p{white-space:pre-line;overflow-wrap:anywhere}\n.toast{position:fixed;left:16px;right:16px;bottom:calc(92px + var(--bot));background:var(--ink);color:#fff;border-radius:12px;padding:13px 16px;z-index:12;max-width:528px;margin:0 auto;font-weight:500}.toast.err{background:#7A1F0B}\n.gold{background:var(--gold);border-radius:18px;text-align:center;padding:22px 16px;margin-top:14px}.gold b{display:block;font:800 74px/.95 'Saira Condensed',sans-serif}.gold strong{font:700 26px/1 'Saira Condensed',sans-serif;display:block}\n.price{width:108px;text-align:right;font-weight:600}.head{display:flex;align-items:center;gap:8px;position:relative}.head img{width:128px;height:128px;margin:-8px -8px -8px auto;flex:none}\n.back{color:#C2DDD0;font-weight:500;padding:6px 12px 10px 0}.save{position:sticky;bottom:calc(78px + var(--bot));background:linear-gradient(#EDF3EE00,var(--bg) 30%);padding:16px 0 8px}.save .btn{margin:0}\n.mid{padding:80px 24px;text-align:center}@media (prefers-reduced-motion:reduce){*{transition:none!important}}\n<\/style><\/head><body><div id=\"app\"><div class=\"mid mut\">Loading<\/div><\/div>\n<script>/*CRYSTALS*/<\/script>\n<script>\nconst tg = window.Telegram && Telegram.WebApp, $ = (q) => document.querySelector(q), esc = (s) => String(s ?? \"\").replace(/[&<>\"]/g, (c) => ({ \"&\": \"&amp;\", \"<\": \"&lt;\", \">\": \"&gt;\", '\"': \"&quot;\" })[c]);\nconst num = (n) => String(n).replace(/\\B(?=(\\d{3})+$)/g, \",\"), pl = (n, w) => `${num(n)} ${w}${n === 1 ? \"\" : \"s\"}`, ppl = (n) => (n === 1 ? \"1 person\" : `${n} people`);\nconst MON = \"Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec\".split(\" \"), nice = (d) => `${+d.slice(8)} ${MON[+d.slice(5, 7) - 1]}`;\nconst add = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10), ago = (d) => { if (!d) return \"never\"; const n = Math.round((Date.parse(D.today) - Date.parse(d)) / 864e5); return n < 1 ? \"today\" : n === 1 ? \"yesterday\" : `${n} days ago`; };\nconst HUE = { ruby: \"#D92B50\", sapphire: \"#2B5BE0\", amethyst: \"#8E3FE0\", topaz: \"#E8B21E\", lime: \"#8CC922\", rose: \"#F08BB0\", ice: \"#8FD9F0\", sunset: \"linear-gradient(90deg,#F5922E,#C22BC0)\", aurora: \"linear-gradient(90deg,#2BD48F,#6A3BE0)\", night: \"#23262E\", diamond: \"linear-gradient(90deg,#fff,#AFC4D6)\" };\nconst GROUP = { all: [\"Everyone\", () => true], active: [\"Active\", (p) => p.active], grind: [\"Grinding\", (p) => p.grind], stopped: [\"Stopped\", (p) => p.stopped], fast: [\"Too fast\", (p) => p.fast.length] };\nlet D = null, tab = \"today\", person = 0, busy = false, find = \"\", filter = \"all\", days = 7;\nlet G = { k: \"coins\", v: \"500\", note: \"\" }, S = { what: \"challenge\", to: \"all\", ex: \"\", text: \"\" }, prices = {}, notes = {};\nconst P = (id) => D.people.find((p) => p.id === id), inGroup = (g) => D.people.filter(GROUP[g][1]);\n\n// ----- talking to the bot -----\nasync function call(b, quiet) {\n  if (busy) return false;\n  busy = true; document.body.style.cursor = \"progress\";\n  document.querySelectorAll(\".btn\").forEach((x) => (x.disabled = true));\n  let r;\n  try { r = await (await fetch(\"app/api\", { method: \"POST\", headers: { \"content-type\": \"application/json\", \"x-init\": (tg && tg.initData) || \"\" }, body: JSON.stringify(b) })).json(); }\n  catch { r = { error: \"No connection. Nothing was changed, or it may still arrive. Check before you try again.\" }; }\n  busy = false; document.body.style.cursor = \"\";\n  if (r.data) D = r.data;\n  if (r.error && !D) { $(\"#app\").innerHTML = `<div class=\"mid\"><h1>Can't open this<\/h1><p class=\"mut\" style=\"margin-top:12px\">${esc(r.error)}<br>Open it from the Admin button in the bot.<\/p><\/div>`; return false; }\n  draw(true);\n  if (r.error || r.say) toast(r.error || r.say, !!r.error);\n  if (tg && tg.HapticFeedback && !quiet) tg.HapticFeedback.notificationOccurred(r.error ? \"error\" : \"success\");\n  return !r.error;\n}\nlet tt;\nfunction toast(text, bad) { document.querySelectorAll(\".toast\").forEach((x) => x.remove()); const e = document.createElement(\"div\"); e.className = \"toast\" + (bad ? \" err\" : \"\"); e.setAttribute(\"role\", \"status\"); e.textContent = text; document.body.append(e); clearTimeout(tt); tt = setTimeout(() => e.remove(), bad ? 6000 : 3200); }\nfunction ask(title, text, yes, go, bad) {\n  document.querySelectorAll(\".toast\").forEach((x) => x.remove());\n  const e = document.createElement(\"div\"); e.className = \"shade\";\n  e.innerHTML = `<div class=\"sheet\" role=\"dialog\" aria-modal=\"true\"><h2>${esc(title)}<\/h2><p class=\"mut\">${esc(text)}<\/p><button class=\"btn big ${bad ? \"bad\" : \"\"}\" data-y>${esc(yes)}<\/button><button class=\"btn big alt\" data-n style=\"margin-top:8px\">Cancel<\/button><\/div>`;\n  e.onclick = (x) => { if (x.target === e || x.target.closest(\"[data-n]\")) e.remove(); else if (x.target.closest(\"[data-y]\")) { e.remove(); go(); } };\n  document.body.append(e); e.querySelector(\"[data-y]\").focus();\n}\n\n// ----- crystals, drawn on the phone and kept -----\nconst pics = {}, queue = [];\nconst gem = (p, big) => { const L = p.stopped ? { ...p.look, col: \"night\", gold: 0 } : p.look, key = JSON.stringify(L) + (big ? \"b\" : \"\"); if (!pics[key] && !queue.some((q) => q.key === key)) queue.push({ key, L, n: big ? 300 : 170 }); return `<img alt=\"\" data-g='${esc(key)}' src=\"${pics[key] || \"data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==\"}\">`; };\nfunction work() {\n  const q = queue.shift(); if (!q) return;\n  const c = document.createElement(\"canvas\"); c.id = \"work\"; c.width = c.height = q.n; c.style.display = \"none\"; document.body.append(c);\n  try { gems([{ id: \"work\", ...q.L }], q.n > 200 ? 420 : 150); pics[q.key] = c.toDataURL(); } catch (e) { pics[q.key] = \"\"; }\n  c.remove(); document.querySelectorAll(\"[data-g]\").forEach((i) => { if (i.dataset.g === q.key && pics[q.key]) i.src = pics[q.key]; });\n  if (queue.length) setTimeout(work, 30);\n}\n\n// ----- screens -----\nconst sub = (p) => (p.paused ? \"Paused\" : p.rest ? \"On a break, streak is safe\" : p.isNew ? \"Hasn't seen the new version\" : `Level ${p.level}, ${p.active ? `${pl(p.n7, \"day\")} in the last 7` : p.last ? `last trained ${ago(p.last)}` : \"no training yet\"}`);\nconst line = (p) => `<button class=\"row\" data-p=\"${p.id}\">${gem(p)}<div><b>${esc(p.name)}${p.me ? \" (you)\" : \"\"}<\/b><span>${esc(sub(p))}<\/span><\/div>${p.fast.length ? `<span style=\"color:var(--red);font-weight:600\">${p.fast.length} too fast<\/span>` : \"\"}<\/button>`;\n\nfunction today() {\n  const did = D.people.filter((p) => p.last === D.today).length, need = [], top = Math.max(1, ...D.chart.map((x) => x.n)), diff = D.wk - D.pw, n = (g) => inGroup(g).length;\n  for (const p of D.people) {\n    if (p.wait) need.push([p.name, `${p.wait} done too fast, says they did it first`, `<button class=\"btn\" data-a='{\"a\":\"trust\",\"id\":${p.id}}'>Trust<\/button>`, p.id]);\n    for (const l of p.odd) need.push([p.name, `${l.name} ${l.kg} kg x ${l.reps}, ${nice(l.date)}. Typing mistake?`, `<button class=\"btn alt\" data-lift=\"${p.id},${l.i}\">Remove<\/button>`, p.id]);\n    if (!p.wait && p.fast.length > 1 && !p.counting) need.push([p.name, `Too fast ${p.fast.length} times in 30 days`, `<button class=\"btn alt\" data-a='{\"a\":\"count\",\"id\":${p.id},\"on\":true}'>Turn on counting<\/button>`, p.id]);\n  }\n  const st = inGroup(\"stopped\").filter((p) => !p.me), fresh = D.people.filter((p) => p.isNew);\n  if (st.length) need.unshift([`${ppl(st.length)} stopped`, `${st.map((p) => p.name).slice(0, 4).join(\", \")}. No training for 7 days`, `<button class=\"btn\" data-back>Bring back<\/button>`]);\n  if (fresh.length) need.unshift([`${ppl(fresh.length)} not told yet`, \"They haven't seen levels and crystals\", `<button class=\"btn\" data-ann>Tell them<\/button>`]);\n  return `<div class=\"hero\"><div class=\"wrap\"><h1>${did ? `${did} trained today` : \"Nobody trained yet\"}<\/h1><div class=\"mut\" style=\"margin-top:6px\">${nice(D.today)}. Tap a crystal to open that person<\/div><button class=\"btn\" data-mygym style=\"margin-top:12px\">Open my gym<\/button>\n<div class=\"wall\">${[...D.people].sort((a, b) => b.n7 - a.n7 || b.level - a.level).slice(0, 40).map((p) => `<button data-p=\"${p.id}\">${gem(p)}${esc(p.name).slice(0, 14)}${p.fast.length ? '<i class=\"dot\"><\/i>' : \"\"}<\/button>`).join(\"\")}<\/div><\/div><\/div>\n<div class=\"nums\">${[[\"all\", \"Total\", \"\"], [\"active\", \"Active\", \"var(--green)\"], [\"grind\", \"Grinding\", \"#96680A\"], [\"fast\", \"Too fast\", \"var(--red)\"]].map(([g, t, c]) => `<button data-f=\"${g}\"><b style=\"color:${c}\">${n(g)}<\/b><span>${t}<\/span><\/button>`).join(\"\")}<\/div>\n<div class=\"wrap\"><h2>Needs you<\/h2>${need.length ? need.map((x) => `<div class=\"row\"><div${x[3] ? ` data-p=\"${x[3]}\"` : \"\"}><b>${esc(x[0])}<\/b><span>${esc(x[1])}<\/span><\/div>${x[2]}<\/div>`).join(\"\") : `<p class=\"mut\">Nothing right now.<\/p>`}\n<h2>${pl(D.wk, \"workout\")} this week${diff ? `, ${Math.abs(diff)} ${diff > 0 ? \"more\" : \"fewer\"} than last` : \"\"}<\/h2><div class=\"bars\">${D.chart.map((x) => `<div class=\"${x.d === D.today ? \"t\" : x.d >= D.week ? \"w\" : \"\"}\"><b>${x.n || \"\"}<\/b><u style=\"height:${Math.max(3, Math.round((x.n / top) * 62))}px\"><\/u>${\"SMTWTFS\"[new Date(x.d + \"T00:00Z\").getUTCDay()]}<\/div>`).join(\"\")}<\/div>\n<h2>Settings<\/h2><div class=\"row\"><div><b>Evening message<\/b><span>At 21:30: who trained, who stopped, who was too fast<\/span><\/div><button class=\"sw ${D.evening ? \"on\" : \"\"}\" role=\"switch\" aria-checked=\"${D.evening}\" aria-label=\"Evening message\" data-a='{\"a\":\"evening\",\"on\":${!D.evening}}'><\/button><\/div>\n<div style=\"padding:14px 0\"><b class=\"c\" style=\"font-weight:700;font-size:21px\">Too fast means under<\/b><div class=\"mut small\" style=\"margin-bottom:10px\">For 20 push-ups. Longer challenges get more time.<\/div><div class=\"chips\">${[5, 10, 15, 20].map((v) => `<button class=\"chip ${D.limit === v ? \"on\" : \"\"}\" data-a='{\"a\":\"limit\",\"v\":${v}}'>${v} sec<\/button>`).join(\"\")}<\/div><\/div>\n<h2>What you changed<\/h2>${D.undo ? `<button class=\"btn alt\" data-a='{\"a\":\"undo\"}' style=\"margin-bottom:8px\">Undo last removal<\/button>` : \"\"}${D.log.length ? D.log.map((l) => `<div class=\"small\" style=\"padding:7px 0;border-bottom:1px solid var(--line)\"><span class=\"mut\">${esc(nice(l.t.slice(0, 10)))}, ${esc(l.t.slice(11))}<\/span><br>${esc(l.x)}<\/div>`).join(\"\") : `<p class=\"mut\">Nothing yet.<\/p>`}<\/div>`;\n}\n\nfunction people() {\n  return `<div class=\"hero\"><div class=\"wrap\"><h1>People<\/h1><\/div><\/div><div class=\"wrap\" style=\"padding-top:14px\"><input class=\"in\" id=\"find\" type=\"search\" placeholder=\"Search by name\" aria-label=\"Search by name\" value=\"${esc(find)}\" autocomplete=\"off\">\n<div class=\"chips\" style=\"margin-top:10px\">${Object.keys(GROUP).map((g) => `<button class=\"chip ${filter === g ? \"on\" : \"\"}\" data-f=\"${g}\">${GROUP[g][0]} ${inGroup(g).length}<\/button>`).join(\"\")}<\/div><div id=\"list\" style=\"margin-top:8px\"><\/div><\/div>`;\n}\nfunction list() {\n  const el = $(\"#list\"); if (!el) return;\n  const L = inGroup(filter).filter((p) => p.name.toLowerCase().includes(find.trim().toLowerCase())).sort((a, b) => b.n7 - a.n7 || b.level - a.level);\n  el.innerHTML = L.length ? L.slice(0, 100).map(line).join(\"\") : `<p class=\"mut\" style=\"padding:18px 0\">${find ? \"Nobody has that name.\" : \"Nobody in this group.\"}<\/p>`;\n  setTimeout(work, 30);\n}\n\nconst KINDS = [[\"coins\", \"Coins\"], [\"col\", \"Colour\"], [\"type\", \"Crystal type\"], [\"shield\", \"Streak shield\"], [\"boost\", \"Double XP\"], [\"core\", \"Gold core\"], [\"title\", \"Title\"]];\nconst FIRST = { coins: \"500\", col: \"ruby\", type: \"mirror\", shield: \"1\", boost: \"7\", core: \"1\", title: \"\" };\nconst giftName = () => ({ coins: () => `${num(+G.v || 0)} coins`, col: () => `${D.colours.find((c) => c.k === G.v)?.n} crystal`, type: () => `${D.types.find((t) => t.k === G.v)?.n} crystal type`, shield: () => \"Streak shield\", boost: () => `Double XP for ${pl(+G.v, \"day\")}`, core: () => \"Gold core\", title: () => `Title \"${G.v.trim()}\"` })[G.k]();\nfunction giftForm() {\n  const pick = (l) => `<div class=\"chips\">${l.map(([v, t, dot]) => `<button class=\"chip ${G.v === v ? \"on\" : \"\"}\" data-v=\"${v}\">${dot ? `<i style=\"background:${dot}\"><\/i>` : \"\"}${t}<\/button>`).join(\"\")}<\/div>`;\n  const body = { coins: () => pick([[\"100\", \"100\"], [\"500\", \"500\"], [\"1500\", \"1,500\"], [\"5000\", \"5,000\"]]) + `<input class=\"in\" id=\"amount\" inputmode=\"numeric\" placeholder=\"Another number\" aria-label=\"Number of coins\" style=\"margin-top:8px\" value=\"${[\"100\", \"500\", \"1500\", \"5000\"].includes(G.v) ? \"\" : esc(G.v)}\">`,\n    col: () => pick(D.colours.slice(1).map((c) => [c.k, c.n, HUE[c.k]])), type: () => pick(D.types.slice(1).map((t) => [t.k, t.n])), boost: () => pick([[\"1\", \"1 day\"], [\"3\", \"3 days\"], [\"7\", \"7 days\"], [\"30\", \"30 days\"]]),\n    title: () => `<input class=\"in\" id=\"title\" maxlength=\"24\" placeholder=\"For example: Leg Day Boss\" aria-label=\"Title\" value=\"${esc(G.v)}\">`, shield: () => `<p class=\"mut\">Covers one empty week, so the streak survives.<\/p>`, core: () => `<p class=\"mut\">The crystal glows from the inside.<\/p>` }[G.k]();\n  return `<div class=\"chips\">${KINDS.map(([k, t]) => `<button class=\"chip ${G.k === k ? \"on\" : \"\"}\" data-k=\"${k}\">${t}<\/button>`).join(\"\")}<\/div><div style=\"margin:12px 0\">${body}<\/div><input class=\"in\" id=\"note\" maxlength=\"200\" placeholder=\"Add a note (optional)\" aria-label=\"Note\" value=\"${esc(G.note)}\">`;\n}\n\nfunction one() {\n  const p = P(person); if (!p) { person = 0; return people(); }\n  let cells = [\"M\", \"T\", \"W\", \"T\", \"F\", \"S\", \"S\"].map((x) => `<em>${x}<\/em>`).join(\"\");\n  for (let i = 0; i < 28; i++) { const d = add(D.from, i), g = p.gym.includes(d), r = p.days.includes(d), c = `${g ? \"y\" : r ? \"r\" : d > D.today ? \"f\" : \"\"} ${d === D.today ? \"td\" : \"\"}`; cells += g ? `<button class=\"${c}\" data-day=\"${d}\" aria-label=\"Workout ${nice(d)}\">${+d.slice(8)}<\/button>` : `<u class=\"${c}\">${+d.slice(8)}<\/u>`; }\n  const sw = (on, lab, small, act, off) => `<div class=\"row\"><div><b>${lab}<\/b><span>${small}<\/span><\/div><button class=\"sw ${on ? \"on\" : \"\"}\" role=\"switch\" aria-checked=\"${on}\" aria-label=\"${lab}\" ${off ? \"disabled style='opacity:.45'\" : `data-a='${JSON.stringify(act)}'`}><\/button><\/div>`;\n  const hint = { run: \"Log runs and cardio\", shop: \"Buy with coins\", chal: \"Short tasks at random times\", boost: \"Training counts twice\", core: \"Crystal glows\", maker: \"Sends challenges for free\", types: \"Without the level\", rare: \"Buy them at any level\" };\n  return `<div class=\"hero\"><div class=\"wrap\"><button class=\"back\" data-back1>‹ People<\/button><div class=\"head\"><div><h1>${esc(p.name)}<\/h1><div style=\"margin-top:8px\">Level ${p.level}<\/div><div class=\"mut\">${num(p.coins)} coins, Discipline ${p.disc}<\/div><div style=\"margin-top:6px;color:${p.stopped ? \"#FF9A78\" : \"#8FE8C0\"}\">${p.last ? `Trained ${ago(p.last)}` : \"No training yet\"}<\/div><\/div>${gem(p, true)}<\/div><\/div><\/div>\n<div class=\"wrap\">${p.paused ? `<p style=\"background:#F6D3C8;border-radius:12px;padding:12px 14px;margin-top:14px\">Paused. The bot doesn't message them or take new logs.<\/p>` : \"\"}\n<h2>Give a gift<\/h2>${giftForm()}<button class=\"btn big\" data-gift=\"${p.id}\">Send ${esc(giftName())}<\/button>\n<h2>Functions<\/h2><div class=\"mut small\" style=\"margin-bottom:8px\">Changes last<\/div><div class=\"chips\">${[[1, \"1 day\"], [7, \"7 days\"], [30, \"30 days\"], [0, \"Forever\"]].map(([v, t]) => `<button class=\"chip ${days === v ? \"on\" : \"\"}\" data-days=\"${v}\">${t}<\/button>`).join(\"\")}<\/div><div style=\"margin-top:6px\">\n${Object.keys(D.features).map((k) => { const f = p.flags[k], own = k === \"chal\" && p.chalOff; return sw(own ? false : f.on, D.features[k], own ? \"They turned this off themselves\" : f.until ? `${f.on ? \"On\" : \"Off\"} until ${nice(f.until)}` : hint[k], { a: \"feature\", id: p.id, k, on: !f.on }, own); }).join(\"\")}<\/div>\n<button class=\"btn alt\" data-a='{\"a\":\"reset\",\"id\":${p.id}}' style=\"margin-top:12px\">Back to normal<\/button>\n<h2>Training<\/h2><div class=\"cal\">${cells}<\/div><p class=\"mut small\" style=\"margin-top:8px\">Green is a workout, blue is only a run. Tap a green day to remove it. Weights stay private.<\/p>\n<h2>Challenges<\/h2><p>${pl(p.done, \"challenge\")} done. ${p.fast.length ? `Too fast ${p.fast.length === 1 ? \"once\" : `${p.fast.length} times`} in 30 days:` : \"Never too fast in 30 days.\"}<\/p>${p.fast.slice(-5).reverse().map((q) => `<div class=\"small mut\" style=\"padding-top:4px\">${nice(q.date)}: ${esc(q.what)} in ${q.sec} sec<\/div>`).join(\"\")}\n${p.wait ? `<button class=\"btn\" data-a='{\"a\":\"trust\",\"id\":${p.id}}' style=\"margin-top:10px\">Trust ${esc(p.wait)}<\/button>` : \"\"}\n${sw(p.counting, \"Counting\", \"They tap after every 5, so it's hard to fake\", { a: \"count\", id: p.id, on: !p.counting })}\n${p.me ? \"\" : `<h2>Write to ${esc(p.name)}<\/h2><textarea class=\"in\" id=\"msg\" maxlength=\"2000\" aria-label=\"Message\" placeholder=\"They can reply through the bot\">${esc(notes[p.id] || \"\")}<\/textarea><button class=\"btn big\" data-write=\"${p.id}\">Send message<\/button>\n<button class=\"btn big ${p.paused ? \"\" : \"bad\"}\" data-pause=\"${p.id}\" style=\"margin-top:30px\">${p.paused ? \"Unpause account\" : \"Pause account\"}<\/button>`}<\/div>`;\n}\n\nfunction sendTab() {\n  const w = S.what, to = `<h2>To<\/h2><div class=\"chips\">${[\"all\", \"active\", \"grind\", \"stopped\"].map((g) => `<button class=\"chip ${S.to === g ? \"on\" : \"\"}\" data-to=\"${g}\">${GROUP[g][0]} ${inGroup(g).length}<\/button>`).join(\"\")}<\/div>`;\n  let body = \"\";\n  if (w === \"challenge\") {\n    const ex = D.exercises.find((e) => e.k === S.ex) || D.exercises[0]; S.ex = ex.k;\n    const can = inGroup(S.to).filter((p) => !p.isNew && !p.paused && !p.rest && !p.chalOff && p.flags.chal.on && !p.hadToday).length, all = inGroup(S.to).length;\n    body = `<h2>Challenge<\/h2><div class=\"chips\">${D.exercises.map((e) => `<button class=\"chip ${e.k === ex.k ? \"on\" : \"\"}\" data-ex=\"${e.k}\">${e.n}<\/button>`).join(\"\")}<\/div>${to}\n<div class=\"gold\"><strong>Sudden challenge<\/strong><b>${ex.tiers[0]} to ${ex.tiers[3]}<\/b><strong>${ex.hold ? \"seconds of plank\" : ex.n}<\/strong><div style=\"margin-top:10px\">Everyone gets a number for their level<\/div><\/div>\n<button class=\"btn big\" data-chal=\"${can}\" ${can ? \"\" : \"disabled\"}>${can ? `Send to ${ppl(can)} now` : \"Nobody can get one now\"}<\/button>${can < all ? `<p class=\"mut small\" style=\"margin-top:8px\">${ppl(all - can)} won't get it: they turned challenges off, already had one today, or haven't opened the new version.<\/p>` : \"\"}`;\n  } else if (w === \"gift\") body = `<h2>Gift<\/h2>${giftForm()}${to}<button class=\"btn big\" data-gift=\"${S.to}\" ${inGroup(S.to).length ? \"\" : \"disabled\"}>Send ${esc(giftName())} to ${ppl(inGroup(S.to).length)}<\/button>`;\n  else { const n = inGroup(S.to).filter((p) => !p.me && !p.paused && !p.rest).length; body = `<h2>Message<\/h2><textarea class=\"in\" id=\"all\" maxlength=\"2000\" aria-label=\"Message\" placeholder=\"Write it here\" style=\"min-height:130px\">${esc(S.text)}<\/textarea>${to}<button class=\"btn big\" data-msg=\"${n}\" ${n ? \"\" : \"disabled\"}>${n ? `Send to ${ppl(n)}` : \"Nobody to send to\"}<\/button>`; }\n  return `<div class=\"hero\"><div class=\"wrap\"><h1>Send<\/h1><\/div><\/div><div class=\"wrap\" style=\"padding-top:14px\"><div class=\"chips\">${[[\"challenge\", \"Challenge\"], [\"gift\", \"Gift\"], [\"message\", \"Message\"]].map(([k, t]) => `<button class=\"chip ${w === k ? \"on\" : \"\"}\" data-what=\"${k}\">${t}<\/button>`).join(\"\")}<\/div>${body}<\/div>`;\n}\n\nfunction shop() {\n  const f = (k, n, now, s) => `<label class=\"row\"><div><b>${n}<\/b><span>${s || `Normal price ${num(D.first[k])}`}<\/span><\/div><input class=\"in price\" inputmode=\"numeric\" data-price=\"${k}\" value=\"${k in prices ? esc(prices[k]) : now}\"><\/label>`;\n  return `<div class=\"hero\"><div class=\"wrap\"><h1>Shop prices<\/h1><div class=\"mut\" style=\"margin-top:6px\">In coins. A workout pays 100, a challenge pays 50<\/div><\/div><\/div><div class=\"wrap\">\n<h2>Help and friends<\/h2>${f(\"shield\", \"Streak shield\", D.price.shield)}${f(\"challenge\", \"Send a challenge\", D.price.challenge)}\n<h2>Crystal colours<\/h2>${D.colours.slice(1).map((c) => f(c.k, c.n, c.p, c.lv ? `Needs level ${c.lv}` : \"\")).join(\"\")}\n<p class=\"mut small\" style=\"margin-top:12px\">People keep what they already bought. New prices work for everyone within a minute.<\/p><div class=\"save\"><button class=\"btn big\" data-save>Save prices<\/button><\/div><\/div>`;\n}\n\nconst ICON = { today: '<path d=\"M12 3l8 9-8 9-8-9z\"/><path d=\"M4 12h16\"/>', people: '<circle cx=\"9\" cy=\"8\" r=\"3.5\"/><path d=\"M2.5 20c.6-4 3-6 6.500-6s5.900 2 6.500 6M16 5a3.500 3.500 0 010 6.500M18 14.500c2 .7 3.200 2.600 3.500 5.500\"/>', send: '<path d=\"M13 2L5 13.500h6L10 22l9-12.500h-6.500z\"/>', shop: '<path d=\"M4 8h16l-1.200 12H5.200zM8.500 8V6.500a3.500 3.500 0 017 0V8\"/>' };\nlet lastKey = \"\";\nfunction draw(keep) {\n  const y = scrollY, wx = $(\".wall\")?.scrollLeft || 0, key = tab + person;\n  $(\"#app\").innerHTML = (person ? one() : { today, people, send: sendTab, shop }[tab]()) + `<nav class=\"tabs\"><div>${[[\"today\", \"Today\"], [\"people\", \"People\"], [\"send\", \"Send\"], [\"shop\", \"Shop\"]].map(([k, t]) => `<button class=\"${tab === k ? \"on\" : \"\"}\" data-t=\"${k}\" ${tab === k ? 'aria-current=\"page\"' : \"\"}><svg viewBox=\"0 0 24 24\">${ICON[k]}<\/svg>${t}<\/button>`).join(\"\")}<\/div><\/nav>`;\n  list(); scrollTo(0, keep || key === lastKey ? y : 0); if ($(\".wall\")) $(\".wall\").scrollLeft = wx; lastKey = key;\n  if (tg && tg.BackButton) person ? tg.BackButton.show() : tg.BackButton.hide();\n  setTimeout(work, 30);\n}\nconst back = () => { person = 0; draw(); };\n\ndocument.addEventListener(\"input\", (e) => {\n  const t = e.target;\n  if (t.id === \"find\") { find = t.value; list(); }\n  if (t.id === \"note\") G.note = t.value;\n  if (t.id === \"msg\") notes[person] = t.value;\n  if (t.id === \"all\") S.text = t.value;\n  if (t.id === \"amount\" || t.id === \"title\") { G.v = t.id === \"amount\" ? t.value.replace(/\\D/g, \"\") : t.value; document.querySelectorAll(\"[data-v].on\").forEach((x) => x.classList.remove(\"on\")); const b = $(\"[data-gift]\"); if (b) b.textContent = `Send ${giftName()}${person ? \"\" : ` to ${ppl(inGroup(S.to).length)}`}`; }\n  if (t.dataset.price) prices[t.dataset.price] = t.value;\n});\ndocument.addEventListener(\"click\", (e) => {\n  const b = e.target.closest(\"button,[data-p]\"); if (!b || b.disabled || busy || !D) return;\n  const d = b.dataset;\n  if (\"mygym\" in d) { location.href = \"me\" + location.hash; return; }\n  if (d.t) { tab = d.t; person = 0; return draw(); }\n  if (d.a) { const act = JSON.parse(d.a); if (act.a === \"feature\") act.days = days; return call(act); }\n  if (d.p) { person = +d.p; tab = \"people\"; G = { k: \"coins\", v: \"500\", note: \"\" }; return draw(); }\n  if (\"back1\" in d) return back();\n  if (d.f) { filter = d.f; tab = \"people\"; person = 0; return draw(); }\n  if (d.k) { G.k = d.k; G.v = FIRST[d.k]; return draw(true); }\n  if (d.v) { G.v = d.v; return draw(true); }\n  if (d.days) { days = +d.days; return draw(true); }\n  if (d.what) { S.what = d.what; return draw(true); }\n  if (d.to) { S.to = d.to; return draw(true); }\n  if (d.ex) { S.ex = d.ex; return draw(true); }\n  if (d.lift) { const [id, i] = d.lift.split(\",\"), l = P(+id).odd.find((x) => x.i === +i); return ask(\"Remove this lift?\", `${P(+id).name}: ${l.name} ${l.kg} kg x ${l.reps}. They get a message, and you can undo it.`, \"Remove lift\", () => call({ a: \"rmlift\", id: +id, i: +i }), true); }\n  if (d.day) return ask(`Remove ${nice(d.day)}?`, `${P(person).name} loses this workout and its XP. They get a message, and you can undo it on the Today tab.`, \"Remove workout\", () => call({ a: \"rmday\", id: person, date: d.day }), true);\n  if (d.pause) { const p = P(+d.pause); return p.paused ? call({ a: \"pause\", id: p.id, on: false }) : ask(`Pause ${p.name}?`, \"The bot stops messaging them and doesn't take new logs. Their progress is kept.\", \"Pause account\", () => call({ a: \"pause\", id: p.id, on: true }), true); }\n  if (d.write) { const text = (notes[person] || \"\").trim(); if (!text) return toast(\"Write something first.\", true); return call({ a: \"write\", id: +d.write, text }).then((ok) => { if (ok) { notes[person] = \"\"; draw(true); } }); }\n  if (\"back\" in d) { const n = inGroup(\"stopped\").length; return ask(\"Bring them back?\", `${ppl(n)} ${n === 1 ? \"gets\" : \"get\"} double XP for 7 days with this note:\\n\"We miss you at training. Come back this week!\"`, `Send to ${ppl(n)}`, () => call({ a: \"gift\", to: \"stopped\", k: \"boost\", v: \"7\", note: \"We miss you at training. Come back this week!\" })); }\n  if (\"ann\" in d) return ask(\"Tell them about the new version?\", \"They see their level, and that their old workouts already count.\", \"Tell them\", () => call({ a: \"announce\" }));\n  if (d.gift) {\n    const solo = /^\\d+$/.test(d.gift), to = solo ? +d.gift : d.gift, n = solo ? 1 : inGroup(to).length;\n    if (G.k === \"coins\" && !(+G.v > 0 && +G.v <= 100000)) return toast(\"Coins go from 1 to 100,000.\", true);\n    if (G.k === \"title\" && G.v.trim().length < 2) return toast(\"Write the title first.\", true);\n    const go = () => call({ a: \"gift\", to, k: G.k, v: G.v, note: G.note }).then((ok) => { if (ok) { G.note = \"\"; draw(true); } });\n    return ask(`Send ${giftName()}?`, `To ${solo ? P(to).name : ppl(n)}${G.note ? `\\n\"${G.note}\"` : \"\"}`, \"Send gift\", go);\n  }\n  if (d.chal) return ask(\"Send it now?\", `${D.exercises.find((x) => x.k === S.ex).n[0].toUpperCase() + D.exercises.find((x) => x.k === S.ex).n.slice(1)} to ${ppl(+d.chal)}. You can't take it back.`, \"Send challenge\", () => call({ a: \"challenge\", to: S.to, ex: S.ex }));\n  if (d.msg) { if (!S.text.trim()) return toast(\"Write something first.\", true); return ask(`Send to ${ppl(+d.msg)}?`, S.text.trim(), \"Send message\", () => call({ a: \"message\", to: S.to, text: S.text }).then((ok) => { if (ok) { S.text = \"\"; draw(true); } })); }\n  if (\"save\" in d) { const out = {}; for (const k in prices) { const t = String(prices[k]).replace(/[ ,]/g, \"\"); if (!/^\\d{1,6}$/.test(t) || +t > 100000) return toast(\"Prices go from 0 to 100,000.\", true); out[k] = +t; } if (!Object.keys(out).length) return toast(\"Nothing changed.\"); return call({ a: \"prices\", prices: out }).then((ok) => { if (ok) { prices = {}; draw(true); } }); }\n});\nif (tg) { tg.ready(); tg.expand(); try { tg.setHeaderColor(\"#071311\"); tg.setBackgroundColor(\"#EDF3EE\"); if (tg.disableVerticalSwipes) tg.disableVerticalSwipes(); } catch {} tg.BackButton && tg.BackButton.onClick(back); }\ncall({ a: \"home\" }, true);\n<\/script><\/body><\/html>\n";
