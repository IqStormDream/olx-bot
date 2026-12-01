// Perfecto Discipline Log: daily plan, quick notes, habits check-in, Russian + Chinese words,
// a focus timer and a designed weekly picture. Runs on a free Cloudflare Worker.
//
// Setup in Cloudflare (this worker > Settings):
//   Variables and Secrets:
//     BOT_TOKEN     (secret) token of this bot from @BotFather
//     CF_ACCOUNT_ID (text)   same as the gym bot   (for the weekly picture)
//     CF_API_TOKEN  (secret) same as the gym bot   (for the weekly picture)
//   Bindings (KV namespace):
//     LIFE -> create new namespace "life"
//     GYM  -> your existing "gym" namespace (optional: fills in the gym habit automatically)
//   Bindings (Workers AI): AI   (voice for Chinese words)
//   Trigger events (Cron): "* * * * *" (every minute: focus timer, reminders, 08:00 plan, 22:00 check-in)
// Then open https://<this-worker>.workers.dev/setup once.

const REPO = "https://raw.githubusercontent.com/IqStormDream/olx-bot/main";
const ART = `${REPO}/gym_art.jpg`;
const ACCENT = "#7c5cff";
const WORDS_PER_DAY = 5;

const DEFAULT_HABITS = [
  { id: "pp", name: "Posted on perfectorising" },
  { id: "pr", name: "Posted for Regant" },
  { id: "ru", name: "Russian practice" },
  { id: "zh", name: "Chinese practice" },
  { id: "gym", name: "Gym" },
  { id: "sleep", name: "Slept before 1am" },
];

const MENU = [
  [["Today", "m_today"], ["Check-in", "m_check"]],
  [["Add task", "m_addtask"], ["My tasks", "m_tasks"]],
  [["Ideas", "m_ideas"], ["Words", "m_words"]],
  [["Quiz me", "q_start"], ["This week", "m_week"]],
  [["Focus", "m_focus"], ["Settings", "m_settings"]],
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const secret = await sha(`hook:${env.BOT_TOKEN}`, 48);

    if (url.pathname === "/setup") {
      const res = await tg(env, "setWebhook", { url: `${url.origin}/hook`, secret_token: secret, allowed_updates: ["message", "callback_query"] });
      return new Response(res.ok ? "Discipline bot connected. Open Telegram and send /start" : `Error: ${res.description}`);
    }
    if (url.pathname === "/hook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) return new Response("forbidden", { status: 403 });
      const update = await request.json();
      ctx.waitUntil(handle(update, env).catch((e) => console.log("error", e && e.stack)));
      return new Response("ok");
    }
    if (url.pathname === "/tts-check") {
      // Shows whether Chinese voice works, without sending anything.
      if (!env.AI) return Response.json({ ai: false });
      try {
        const r = await env.AI.run("@cf/myshell-ai/melotts", { prompt: "你好。", lang: "zh" });
        const b = await toBytes(r);
        return Response.json({ ai: true, type: typeof r, ctor: r?.constructor?.name, keys: r && typeof r === "object" ? Object.keys(r) : null, bytes: b ? b.length : 0, head: b ? [...b.slice(0, 4)] : null });
      } catch (e) {
        return Response.json({ ai: true, error: String(e && e.message) });
      }
    }
    return new Response("Perfecto Discipline Log is running.");
  },

  async scheduled(event, env, ctx) {
    const chats = JSON.parse((await env.LIFE.get("chats")) || "[]");
    const at = new Date(event.scheduledTime || Date.now());
    const hm = at.getUTCHours() * 60 + at.getUTCMinutes();
    // old setup used two crons; new setup uses one "*/5 * * * *" and checks the time here
    const isMorning = event.cron === "0 3 * * *" || (event.cron !== "0 17 * * *" && hm === 3 * 60);
    const isEvening = event.cron === "0 17 * * *" || (event.cron !== "0 3 * * *" && hm === 17 * 60);
    for (const chatId of chats) {
      try {
        if (isMorning) await morning(env, chatId);
        if (isEvening) await sendCheckin(env, chatId, true);
        await dueReminders(env, chatId);
        await focusTick(env, chatId);
      } catch (e) {
        console.log("cron", e && e.stack);
      }
    }
  },
};

// ---------- routing ----------

async function handle(update, env) {
  if (!env.LIFE) {
    const chatId = update.message?.chat.id || update.callback_query?.message.chat.id;
    if (chatId) await tg(env, "sendMessage", { chat_id: chatId, text: "Storage isn't set up yet: add the LIFE KV binding in Cloudflare." });
    return;
  }

  if (update.message) {
    const msg = update.message;
    const chatId = msg.chat.id;
    await remember(env, chatId);
    const text = (msg.text || "").trim();
    if (text.startsWith("/")) {
      await env.LIFE.delete(`${chatId}:awaiting`);
      return showMenu(env, chatId, "<b>Discipline Log</b>\nSend me anything during the day (a task, an idea) and I'll file it.");
    }
    const awaiting = await env.LIFE.get(`${chatId}:awaiting`);
    if (awaiting) return answer(env, chatId, awaiting, text);
    if (!text) return showMenu(env, chatId);
    // quick note: ask where it goes
    await env.LIFE.put(`${chatId}:note`, text.slice(0, 300));
    return send(env, chatId, `Save "${esc(text.slice(0, 80))}" as:`, { reply_markup: kb([[["Task", "n_task"], ["Content idea", "n_idea"]], [["Cancel", "n_cancel"]]]) });
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const msgId = cq.message.message_id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  await remember(env, chatId);

  if (data === "m_menu") return showMenu(env, chatId);
  if (data === "m_today") return sendToday(env, chatId, false);
  if (data === "m_check") return sendCheckin(env, chatId, false);
  if (data.startsWith("h_")) return toggleHabit(env, chatId, msgId, data.slice(2));
  if (data === "c_done") return checkinDone(env, chatId, msgId);
  if (data === "m_addtask") return ask(env, chatId, "task", "Send the task, for example <code>Film the office text video</code>.");
  if (data === "m_tasks") return showTasks(env, chatId);
  if (data.startsWith("t_")) return taskDone(env, chatId, msgId, data.slice(2));
  if (data.startsWith("td_")) return setDue(env, chatId, msgId, data.slice(3));
  if (data.startsWith("tp_")) return pickDay(env, chatId, msgId, data.slice(3));
  if (data.startsWith("tr_")) return setRemind(env, chatId, msgId, data.slice(3));
  if (data.startsWith("rs_")) return snooze(env, chatId, msgId, data.slice(3));
  if (data.startsWith("tx_")) return taskDone(env, chatId, msgId, data.slice(3), true);
  if (data === "m_ideas") return showIdeas(env, chatId);
  if (data.startsWith("id_del_")) return ideaDelete(env, chatId, data.slice(7));
  if (data === "m_words") return send(env, chatId, await wordsText(env, chatId, today()), { reply_markup: WORDS_KB });
  if (data === "zh_listen") return listenWords(env, chatId);
  if (data === "lq_start") return listenQuizStart(env, chatId);
  if (data.startsWith("lq_")) return listenQuizAnswer(env, chatId, msgId, data.slice(3));
  if (data === "q_start") return quizStart(env, chatId);
  if (data.startsWith("q_")) return quizAnswer(env, chatId, msgId, data.slice(2));
  if (data === "m_week") return sendWeek(env, chatId, weekStart(today()));
  if (data.startsWith("w_")) return sendWeek(env, chatId, data.slice(2));
  if (data === "n_task" || data === "n_idea" || data === "n_cancel") return fileNote(env, chatId, data);
  if (data === "m_settings" || data.startsWith("s_")) return settings(env, chatId, data);
  if (data === "m_focus" || data.startsWith("f_")) return focusAction(env, chatId, msgId, data);
  return showMenu(env, chatId);
}

function showMenu(env, chatId, text = "<b>Discipline Log</b>") {
  return send(env, chatId, text, { reply_markup: kb(MENU) });
}

// ---------- data ----------

function today(offsetDays = 0) {
  return new Date(Date.now() + 5 * 3600 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
}
function addDays(d, n) {
  return new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
}
function weekStart(d) {
  const wd = (new Date(Date.parse(d)).getUTCDay() + 6) % 7; // Monday = 0
  return addDays(d, -wd);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function pretty(d) {
  return `${+d.slice(8)} ${MONTHS[+d.slice(5, 7) - 1]}`;
}

async function getJSON(env, key, fallback) {
  const v = await env.LIFE.get(key);
  return v ? JSON.parse(v) : fallback;
}
async function putJSON(env, key, v) {
  await env.LIFE.put(key, JSON.stringify(v));
}

async function remember(env, chatId) {
  const chats = JSON.parse((await env.LIFE.get("chats")) || "[]");
  if (!chats.includes(chatId)) {
    chats.push(chatId);
    await env.LIFE.put("chats", JSON.stringify(chats));
  }
}

async function getHabits(env, chatId) {
  return getJSON(env, `${chatId}:habits`, DEFAULT_HABITS);
}

// Gym days come from the gym bot when its storage is connected.
async function gymInfo(env, chatId) {
  if (!env.GYM) return null;
  try {
    const days = JSON.parse((await env.GYM.get(`${chatId}:days`)) || "{}");
    const settings = JSON.parse((await env.GYM.get(`${chatId}:settings`)) || "{}");
    const gymDays = settings.gymDays || [0, 1, 2, 3, 4, 5, 6];
    const trained = (d) => { const v = days[d]; return v === "gym" || v?.type === "gym"; };
    return { trained, isGymDay: (d) => gymDays.includes(new Date(Date.parse(d)).getUTCDay()) };
  } catch {
    return null;
  }
}

// Is the habit expected on this date? (gym only on your gym days, or if you trained anyway)
function expected(h, d, gym) {
  if (h.id === "gym" && gym) return gym.isGymDay(d) || gym.trained(d);
  return true;
}

async function dayDone(env, chatId, d, habits, gym) {
  const log = await getJSON(env, `${chatId}:log`, {});
  const done = { ...(log[d] || {}) };
  if (gym && habits.some((h) => h.id === "gym") && gym.trained(d)) done.gym = true;
  return done;
}

// ---------- morning plan ----------

async function morning(env, chatId) {
  await sendToday(env, chatId, true);
  // Monday morning: last week's picture
  if (new Date(Date.parse(today())).getUTCDay() === 1) await sendWeek(env, chatId, addDays(weekStart(today()), -7));
}

async function todayText(env, chatId, isMorning = false) {
  const d = today();
  const tasks = sortTasks((await getJSON(env, `${chatId}:tasks`, [])).filter((t) => !t.done));
  const lines = [isMorning ? `<b>Good morning, Perfecto.</b> ${pretty(d)}` : `<b>Today</b>, ${pretty(d)}`];

  lines.push("", "<b>Top 3 priorities</b>");
  if (tasks.length) tasks.slice(0, 3).forEach((t, i) => lines.push(`${i + 1}. ${esc(t.text)}${t.due ? ` (${dueLabel(t)})` : ""}`));
  else lines.push("No tasks yet. Send me one any time.");
  if (tasks.length > 3) lines.push(`(+${tasks.length - 3} more in My tasks)`);

  const idea = await contentIdea(env, chatId);
  if (idea) lines.push("", "<b>Content idea</b>", esc(idea));

  lines.push("", await wordsText(env, chatId, d, true));

  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const done = await dayDone(env, chatId, d, habits, gym);
  const todo = habits.filter((h) => expected(h, d, gym) && !done[h.id] && h.id !== "sleep");
  if (todo.length) lines.push("", `<b>Today's habits:</b> ${esc(todo.map((h) => h.name).join(", "))}`);
  const fm = await focusMinutes(env, chatId, d, d);
  if (fm) lines.push("", `<b>Focus today:</b> ${fmtMin(fm)}`);
  return lines.join("\n");
}

async function contentIdea(env, chatId) {
  const ideas = await getJSON(env, `${chatId}:ideas`, []);
  if (ideas.length) return `From your list: ${ideas[0].text}`;
  try {
    const c = await (await fetch(`${REPO}/content.json`, { cf: { cacheTtl: 600 } })).json();
    if (c.best_today) return c.best_today;
  } catch {}
  return "";
}

// ---------- words ----------

let WORDS = null;
async function words() {
  if (!WORDS) WORDS = await (await fetch(`${REPO}/words.json`, { cf: { cacheTtl: 3600 } })).json();
  return WORDS;
}

async function todaysWords(env, chatId, d) {
  const w = await words();
  const start = await getStart(env, chatId);
  const n = Math.max(0, Math.round((Date.parse(d) - Date.parse(start)) / 86400000));
  const pick = (list) => Array.from({ length: WORDS_PER_DAY }, (_, i) => list[(n * WORDS_PER_DAY + i) % list.length]);
  return { ru: pick(w.ru), zh: pick(w.zh) };
}

async function getStart(env, chatId) {
  let s = await env.LIFE.get(`${chatId}:start`);
  if (!s) { s = today(); await env.LIFE.put(`${chatId}:start`, s); }
  return s;
}

async function wordsText(env, chatId, d, short = false) {
  const { ru, zh } = await todaysWords(env, chatId, d);
  const lines = [`<b>Russian words</b>`, ...ru.map(([w, t, m]) => `${esc(w)} (${esc(t)}): ${esc(m)}`), "", `<b>Chinese words</b>`, ...zh.map(([w, p, m]) => `${esc(w)} (${esc(p)}): ${esc(m)}`)];
  if (!short) lines.push("", "Tap Listen to hear the Chinese words. Quiz me or Listening quiz counts as practice.");
  return lines.join("\n");
}

// ---------- quiz ----------

async function quizStart(env, chatId) {
  const d = today();
  const { ru, zh } = await todaysWords(env, chatId, d);
  const w = await words();
  const qs = [];
  const make = (item, lang) => {
    const pool = (lang === "ru" ? w.ru : w.zh).filter((x) => x[2] !== item[2]);
    const wrong = [];
    while (wrong.length < 2) { const x = pool[Math.floor(Math.random() * pool.length)][2]; if (!wrong.includes(x)) wrong.push(x); }
    const options = [item[2], ...wrong].sort(() => Math.random() - 0.5);
    return { word: `${item[0]} (${item[1]})`, lang, options, answer: options.indexOf(item[2]) };
  };
  ru.forEach((x) => qs.push(make(x, "ru")));
  zh.forEach((x) => qs.push(make(x, "zh")));
  qs.sort(() => Math.random() - 0.5);
  await putJSON(env, `${chatId}:quiz`, { qs, i: 0, score: 0, date: d });
  return askQuestion(env, chatId, { qs, i: 0, score: 0 });
}

function askQuestion(env, chatId, quiz) {
  const q = quiz.qs[quiz.i];
  return send(env, chatId, `<b>Question ${quiz.i + 1}/${quiz.qs.length}</b> (${q.lang === "ru" ? "Russian" : "Chinese"})\nWhat does <b>${esc(q.word)}</b> mean?`, {
    reply_markup: kb(q.options.map((o, j) => [[o, `q_${j}`]])),
  });
}

async function quizAnswer(env, chatId, msgId, arg) {
  const quiz = await getJSON(env, `${chatId}:quiz`, null);
  if (!quiz) return quizStart(env, chatId);
  const q = quiz.qs[quiz.i];
  const right = parseInt(arg, 10) === q.answer;
  if (right) quiz.score++;
  await tg(env, "editMessageText", {
    chat_id: chatId, message_id: msgId, parse_mode: "HTML",
    text: `${esc(q.word)}: <b>${esc(q.options[q.answer])}</b> ${right ? "(correct)" : "(wrong)"}`,
  });
  quiz.i++;
  if (quiz.i < quiz.qs.length) {
    await putJSON(env, `${chatId}:quiz`, quiz);
    return askQuestion(env, chatId, quiz);
  }
  await env.LIFE.delete(`${chatId}:quiz`);
  // a finished quiz counts as practice for both languages
  const log = await getJSON(env, `${chatId}:log`, {});
  log[today()] = { ...(log[today()] || {}), ru: true, zh: true };
  await putJSON(env, `${chatId}:log`, log);
  return send(env, chatId, `Quiz done: <b>${quiz.score}/${quiz.qs.length}</b>. Russian and Chinese practice ticked for today.`, { reply_markup: kb([[["Again", "q_start"], ["Menu", "m_menu"]]]) });
}

// ---------- Chinese voice ----------

const WORDS_KB = kb([[["Listen (Chinese)", "zh_listen"], ["Listening quiz", "lq_start"]], [["Quiz me", "q_start"], ["Menu", "m_menu"]]]);

async function speak(env, text) {
  const key = `tts:${await sha(text, 24)}`;
  const cached = await env.LIFE.get(key, "arrayBuffer");
  if (cached) return new Uint8Array(cached);
  if (!env.AI) return null;
  try {
    const r = await env.AI.run("@cf/myshell-ai/melotts", { prompt: text, lang: "zh" });
    const bin = await toBytes(r);
    if (!bin || !bin.length) {
      console.log("tts empty", typeof r, r && r.constructor && r.constructor.name, r && typeof r === "object" ? Object.keys(r).join(",") : "");
      return null;
    }
    await env.LIFE.put(key, bin, { expirationTtl: 60 * 60 * 24 * 90 });
    return bin;
  } catch (e) {
    console.log("tts error", e && e.message);
    await env.LIFE.put("tts:lastError", String((e && e.message) || e).slice(0, 300));
    return null;
  }
}

// The model can answer with base64 text, raw bytes, a stream or { audio }.
async function toBytes(x) {
  if (!x) return null;
  if (typeof x === "string") { try { return Uint8Array.from(atob(x.replace(/^data:[^,]*,/, "")), (c) => c.charCodeAt(0)); } catch { return null; } }
  if (x instanceof Uint8Array) return x;
  if (x instanceof ArrayBuffer) return new Uint8Array(x);
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
  if (typeof x.getReader === "function") return new Uint8Array(await new Response(x).arrayBuffer());
  if (typeof x.arrayBuffer === "function") return new Uint8Array(await x.arrayBuffer());
  if (x.audio !== undefined) return toBytes(x.audio);
  if (x.result !== undefined) return toBytes(x.result);
  return null;
}

async function sendVoice(env, chatId, audio, caption, replyMarkup) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
  form.append("voice", new Blob([audio], { type: "audio/mpeg" }), "word.mp3");
  return (await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendVoice`, { method: "POST", body: form })).json()).ok;
}

const NO_VOICE = "Voice isn't switched on yet: the AI binding is missing in Cloudflare.";

async function listenWords(env, chatId) {
  const { zh } = await todaysWords(env, chatId, today());
  await tg(env, "sendChatAction", { chat_id: chatId, action: "record_voice" });
  for (const [w, p, m] of zh) {
    const audio = await speak(env, `${w}。${w}。`); // said twice
    if (!audio) return send(env, chatId, NO_VOICE);
    await sendVoice(env, chatId, audio, `<b>${esc(w)}</b>  ${esc(p)}  ·  ${esc(m)}`);
  }
  return send(env, chatId, "Repeat each one out loud twice. Then try the Listening quiz.", { reply_markup: kb([[["Listening quiz", "lq_start"], ["Menu", "m_menu"]]]) });
}

// Words you've already seen (all days so far), for the listening quiz.
async function learnedZh(env, chatId) {
  const w = await words();
  const start = await getStart(env, chatId);
  const n = Math.max(0, Math.round((Date.parse(today()) - Date.parse(start)) / 86400000));
  const count = Math.min(w.zh.length, (n + 1) * WORDS_PER_DAY);
  return w.zh.slice(0, count); // day n shows words n*5 .. n*5+4
}

async function listenQuizStart(env, chatId) {
  const pool = await learnedZh(env, chatId);
  const all = (await words()).zh;
  const picks = pool.slice().sort(() => Math.random() - 0.5).slice(0, 5);
  const qs = picks.map((item) => {
    const wrong = [];
    // skip words that sound the same (他 and 她 are both "tā")
    while (wrong.length < 3) { const [, xp, x] = all[Math.floor(Math.random() * all.length)]; if (x !== item[2] && xp !== item[1] && !wrong.includes(x)) wrong.push(x); }
    const options = [item[2], ...wrong].sort(() => Math.random() - 0.5);
    return { item, options, answer: options.indexOf(item[2]) };
  });
  const quiz = { qs, i: 0, score: 0 };
  await putJSON(env, `${chatId}:lquiz`, quiz);
  return listenAsk(env, chatId, quiz);
}

async function listenAsk(env, chatId, quiz) {
  const q = quiz.qs[quiz.i];
  await tg(env, "sendChatAction", { chat_id: chatId, action: "record_voice" });
  const audio = await speak(env, `${q.item[0]}。${q.item[0]}。`);
  if (!audio) return send(env, chatId, NO_VOICE);
  return sendVoice(env, chatId, audio, `<b>Listen ${quiz.i + 1}/${quiz.qs.length}.</b> What does it mean?`, kb(q.options.map((o, j) => [[o, `lq_${j}`]])));
}

async function listenQuizAnswer(env, chatId, msgId, arg) {
  const quiz = await getJSON(env, `${chatId}:lquiz`, null);
  if (!quiz) return listenQuizStart(env, chatId);
  const q = quiz.qs[quiz.i];
  const right = parseInt(arg, 10) === q.answer;
  if (right) quiz.score++;
  const [w, p, m] = q.item;
  await tg(env, "editMessageCaption", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", caption: `${right ? "Correct." : "Not quite."} <b>${esc(w)}</b>  ${esc(p)}  ·  ${esc(m)}`, reply_markup: { inline_keyboard: [] } });
  quiz.i++;
  if (quiz.i < quiz.qs.length) {
    await putJSON(env, `${chatId}:lquiz`, quiz);
    return listenAsk(env, chatId, quiz);
  }
  await env.LIFE.delete(`${chatId}:lquiz`);
  const log = await getJSON(env, `${chatId}:log`, {});
  log[today()] = { ...(log[today()] || {}), zh: true };
  await putJSON(env, `${chatId}:log`, log);
  return send(env, chatId, `Listening quiz: <b>${quiz.score}/${quiz.qs.length}</b>. Chinese practice ticked for today.`, { reply_markup: kb([[["Again", "lq_start"], ["Listen to today's words", "zh_listen"]], [["Menu", "m_menu"]]]) });
}

// ---------- check-in ----------

async function sendCheckin(env, chatId, fromCron) {
  const d = today();
  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const done = await dayDone(env, chatId, d, habits, gym);
  const list = habits.filter((h) => expected(h, d, gym));
  if (fromCron && list.every((h) => done[h.id])) return; // already complete
  return send(env, chatId, `<b>Check-in</b>, ${pretty(d)}\nTap what you did today, then Done.`, { reply_markup: checkinKb(list, done) });
}

function checkinKb(list, done) {
  const rows = list.map((h) => [[`${done[h.id] ? "✓ " : "○ "}${h.name}${h.id === "sleep" ? " (last night)" : ""}`, `h_${h.id}`]]);
  rows.push([["Done", "c_done"]]);
  return kb(rows);
}

async function toggleHabit(env, chatId, msgId, id) {
  const d = today();
  const log = await getJSON(env, `${chatId}:log`, {});
  const day = { ...(log[d] || {}) };
  day[id] = !day[id];
  log[d] = day;
  await putJSON(env, `${chatId}:log`, log);
  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const done = await dayDone(env, chatId, d, habits, gym);
  return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: checkinKb(habits.filter((h) => expected(h, d, gym)), done) });
}

async function checkinDone(env, chatId, msgId) {
  const d = today();
  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const done = await dayDone(env, chatId, d, habits, gym);
  const list = habits.filter((h) => expected(h, d, gym));
  const n = list.filter((h) => done[h.id]).length;
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  const score = list.length ? Math.round((n / list.length) * 100) : 0;
  const streak = await bestStreakText(env, chatId, habits, gym);
  const line = score === 100 ? "Perfect day." : score >= 70 ? "Solid day." : score >= 40 ? "Half done. Tomorrow, more." : "Rough day. Reset tomorrow.";
  return showMenu(env, chatId, `Today: <b>${n}/${list.length}</b> (${score}%). ${line}${streak ? `\n${streak}` : ""}`);
}

async function streakFor(env, chatId, h, gym, log) {
  let s = 0;
  for (let i = 0; i < 365; i++) {
    const d = today(-i);
    if (!expected(h, d, gym)) continue;
    const done = (log[d] || {})[h.id] || (h.id === "gym" && gym?.trained(d));
    if (done) s++;
    else if (i === 0) continue; // today not done yet doesn't break the streak
    else break;
  }
  return s;
}

async function bestStreakText(env, chatId, habits, gym) {
  const log = await getJSON(env, `${chatId}:log`, {});
  let best = null;
  for (const h of habits) {
    const s = await streakFor(env, chatId, h, gym, log);
    if (!best || s > best.s) best = { h, s };
  }
  return best && best.s >= 2 ? `Longest streak: ${esc(best.h.name)}, ${best.s} in a row.` : "";
}

// ---------- tasks and ideas ----------

async function fileNote(env, chatId, data) {
  const text = await env.LIFE.get(`${chatId}:note`);
  await env.LIFE.delete(`${chatId}:note`);
  if (!text || data === "n_cancel") return showMenu(env, chatId, "Not saved.");
  if (data === "n_task") return addTask(env, chatId, text);
  const ideas = await getJSON(env, `${chatId}:ideas`, []);
  ideas.unshift({ text, date: today() });
  await putJSON(env, `${chatId}:ideas`, ideas.slice(0, 100));
  return showMenu(env, chatId, `Idea saved (${ideas.length} in your list). It will show up in your morning plan.`);
}

// ---------- deadlines and reminders ----------

const WD_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WD_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function nowTashkentMinutes() {
  const d = new Date(Date.now() + 5 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

// "call supplier tomorrow 15:00" -> { text: "call supplier", due: "2026-11-30", time: "1500" }
function parseWhen(raw) {
  let text = " " + raw + " ";
  let due = null, time = null;
  const t = today();
  const tryRm = (re, fn) => { const m = text.match(re); if (m) { fn(m); text = text.replace(m[0], " "); } };
  tryRm(/\s(?:at\s)?(\d{1,2})[:.](\d{2})(?=\s)/i, (m) => { if (+m[1] < 24 && +m[2] < 60) time = `${m[1].padStart(2, "0")}${m[2]}`; });
  if (!time) tryRm(/\sat\s(\d{1,2})(?=\s)/i, (m) => { if (+m[1] < 24) time = `${m[1].padStart(2, "0")}00`; });
  tryRm(/\s(today|bugun|сегодня)(?=\s)/i, () => (due = t));
  tryRm(/\s(tomorrow|ertaga|завтра)(?=\s)/i, () => (due = addDays(t, 1)));
  tryRm(new RegExp(`\\s(?:on\\s)?(${WD_NAMES.join("|")})(?=\\s)`, "i"), (m) => {
    const target = WD_NAMES.indexOf(m[1].toLowerCase());
    const cur = new Date(Date.parse(t)).getUTCDay();
    due = addDays(t, ((target - cur + 7) % 7) || 7);
  });
  tryRm(/\s(\d{1,2})[./](\d{1,2})(?=\s)/, (m) => {
    const y = +t.slice(0, 4);
    let d = `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    if (d < t) d = `${y + 1}${d.slice(4)}`;
    if (!isNaN(Date.parse(d))) due = d;
  });
  if (time && !due) {
    const mins = +time.slice(0, 2) * 60 + +time.slice(2);
    due = mins > nowTashkentMinutes() ? t : addDays(t, 1);
  }
  return { text: text.replace(/\s+/g, " ").trim() || raw.trim(), due, time };
}

function remindTs(due, time) {
  // Tashkent local time -> UTC timestamp
  return Date.parse(`${due}T${time.slice(0, 2)}:${time.slice(2)}:00Z`) - 5 * 3600 * 1000;
}

function dueLabel(t) {
  if (!t.due) return "";
  const td = today();
  const day = t.due === td ? "today" : t.due === addDays(td, 1) ? "tomorrow" : `${WD_SHORT[new Date(Date.parse(t.due)).getUTCDay()]} ${pretty(t.due)}`;
  const late = t.due < td ? "overdue, was " : "";
  return `${late}${day}${t.time ? ` ${t.time.slice(0, 2)}:${t.time.slice(2)}` : ""}`;
}

function sortTasks(tasks) {
  return tasks.slice().sort((a, b) => (a.due || "9999") .localeCompare(b.due || "9999") || (a.time || "9999").localeCompare(b.time || "9999") || a.id.localeCompare(b.id));
}

async function addTask(env, chatId, raw) {
  const { text, due, time } = parseWhen(raw.slice(0, 200));
  const tasks = await getJSON(env, `${chatId}:tasks`, []);
  const task = { id: Date.now().toString(36), text, done: false, created: today(), due, time, remindAt: due && time ? remindTs(due, time) : null };
  tasks.push(task);
  await putJSON(env, `${chatId}:tasks`, tasks);
  if (due && time) {
    return showMenu(env, chatId, `Task added: <b>${esc(text)}</b>\nDue ${dueLabel(task)}. I'll remind you then.`);
  }
  if (due) return askRemind(env, chatId, task, `Task added: <b>${esc(text)}</b>, due ${dueLabel(task)}.\nRemind you at what time?`);
  return send(env, chatId, `Task added: <b>${esc(text)}</b>\nWhen is it due?\n(Tip: next time just write it, like "call supplier tomorrow 15:00".)`, {
    reply_markup: kb([
      [["Today", `td_${task.id}_${today()}`], ["Tomorrow", `td_${task.id}_${addDays(today(), 1)}`]],
      [["Pick a day", `tp_${task.id}`], ["No deadline", `td_${task.id}_none`]],
    ]),
  });
}

async function updateTask(env, chatId, id, fn) {
  const tasks = await getJSON(env, `${chatId}:tasks`, []);
  const t = tasks.find((x) => x.id === id);
  if (t) { fn(t); await putJSON(env, `${chatId}:tasks`, tasks); }
  return t;
}

async function setDue(env, chatId, msgId, arg) {
  const [id, d] = arg.split("_");
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  const t = await updateTask(env, chatId, id, (x) => { x.due = d === "none" ? null : d; x.time = null; x.remindAt = null; });
  if (!t) return showMenu(env, chatId);
  if (!t.due) return showMenu(env, chatId, `Saved without a deadline.`);
  return askRemind(env, chatId, t, `Due ${dueLabel(t)}. Remind you at what time?`);
}

function pickDay(env, chatId, msgId, id) {
  const days = Array.from({ length: 8 }, (_, i) => addDays(today(), i + 2));
  const rows = [];
  for (let i = 0; i < days.length; i += 4) rows.push(days.slice(i, i + 4).map((d) => [`${WD_SHORT[new Date(Date.parse(d)).getUTCDay()]} ${+d.slice(8)}`, `td_${id}_${d}`]));
  return tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: kb(rows) });
}

function askRemind(env, chatId, t, text) {
  const now = nowTashkentMinutes();
  const opts = ["0900", "1200", "1500", "1800", "2100"].filter((x) => t.due !== today() || +x.slice(0, 2) * 60 > now);
  const rows = [];
  for (let i = 0; i < opts.length; i += 3) rows.push(opts.slice(i, i + 3).map((x) => [`${x.slice(0, 2)}:00`, `tr_${t.id}_${x}`]));
  rows.push([["Other time", `tr_${t.id}_ask`], ["No reminder", `tr_${t.id}_none`]]);
  return send(env, chatId, text, { reply_markup: kb(rows) });
}

async function setRemind(env, chatId, msgId, arg) {
  const [id, x] = arg.split("_");
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  if (x === "ask") {
    await env.LIFE.put(`${chatId}:awaiting`, `time:${id}`);
    return send(env, chatId, "Send the time, like <code>16:45</code>. Or send /cancel.");
  }
  if (x === "none") return showMenu(env, chatId, "Saved. No reminder, it'll show in your morning plan.");
  return applyRemind(env, chatId, id, x);
}

async function applyRemind(env, chatId, id, hhmm) {
  const t = await updateTask(env, chatId, id, (x) => {
    if (!x.due) x.due = today();
    x.time = hhmm;
    x.remindAt = remindTs(x.due, hhmm);
    x.reminded = false;
  });
  if (!t) return showMenu(env, chatId);
  const past = t.remindAt < Date.now();
  if (past) await updateTask(env, chatId, id, (x) => { x.reminded = true; });
  return showMenu(env, chatId, past ? `That time already passed today, so it's saved for ${dueLabel(t)} without a reminder. Change it from My tasks if needed.` : `I'll remind you ${dueLabel(t)}.`);
}

async function dueReminders(env, chatId) {
  const tasks = await getJSON(env, `${chatId}:tasks`, []);
  const now = Date.now();
  let changed = false;
  for (const t of tasks) {
    if (t.done || !t.remindAt || t.reminded || t.remindAt > now) continue;
    if (now - t.remindAt > 6 * 3600 * 1000) { t.reminded = true; changed = true; continue; } // too old, skip quietly
    t.reminded = true;
    changed = true;
    await send(env, chatId, `<b>Reminder:</b> ${esc(t.text)}`, {
      reply_markup: kb([[["Done", `tx_${t.id}`], ["In 1 hour", `rs_${t.id}_1h`], ["Tomorrow", `rs_${t.id}_tm`]]]),
    });
  }
  if (changed) await putJSON(env, `${chatId}:tasks`, tasks);
}

async function snooze(env, chatId, msgId, arg) {
  const [id, how] = arg.split("_");
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  const t = await updateTask(env, chatId, id, (x) => {
    if (how === "1h") {
      x.remindAt = Date.now() + 3600 * 1000;
      const local = new Date(x.remindAt + 5 * 3600 * 1000).toISOString();
      x.due = local.slice(0, 10);
      x.time = local.slice(11, 13) + local.slice(14, 16);
    } else {
      x.due = addDays(today(), 1);
      x.time = x.time || "0900";
      x.remindAt = remindTs(x.due, x.time);
    }
    x.reminded = false;
  });
  return send(env, chatId, t ? `Okay, I'll remind you ${dueLabel(t)}.` : "Task not found.");
}

async function showTasks(env, chatId) {
  const tasks = sortTasks((await getJSON(env, `${chatId}:tasks`, [])).filter((t) => !t.done));
  if (!tasks.length) return send(env, chatId, "No open tasks. Send me one any time.", { reply_markup: kb([[["Add task", "m_addtask"], ["Menu", "m_menu"]]]) });
  const rows = tasks.slice(0, 15).map((t, i) => [[`○ ${i < 3 ? "★ " : ""}${t.text}${t.due ? ` (${dueLabel(t)})` : ""}`.slice(0, 64), `t_${t.id}`]]);
  rows.push([["Add task", "m_addtask"], ["Menu", "m_menu"]]);
  return send(env, chatId, "<b>Open tasks</b>\nThe first 3 (★) are your priorities. Tap a task when it's done.", { reply_markup: kb(rows) });
}

async function taskDone(env, chatId, msgId, id, fromReminder = false) {
  const tasks = await getJSON(env, `${chatId}:tasks`, []);
  const t = tasks.find((x) => x.id === id);
  if (t) { t.done = true; t.doneAt = today(); }
  // keep finished tasks for 60 days for the weekly count
  const cutoff = today(-60);
  await putJSON(env, `${chatId}:tasks`, tasks.filter((x) => !x.done || x.doneAt >= cutoff));
  await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } });
  if (fromReminder) return send(env, chatId, t ? `Done: ${esc(t.text)}` : "Already done.");
  await send(env, chatId, t ? `Done: ${esc(t.text)}` : "Already done.");
  return showTasks(env, chatId);
}

async function showIdeas(env, chatId) {
  const ideas = await getJSON(env, `${chatId}:ideas`, []);
  if (!ideas.length) return send(env, chatId, "No ideas saved yet. Send me any idea and tap Content idea.", { reply_markup: kb([[["Menu", "m_menu"]]]) });
  const rows = ideas.slice(0, 12).map((x, i) => [[`Filmed / remove: ${x.text}`.slice(0, 60), `id_del_${i}`]]);
  rows.push([["Menu", "m_menu"]]);
  return send(env, chatId, "<b>Content ideas</b>\n" + ideas.slice(0, 12).map((x, i) => `${i + 1}. ${esc(x.text)}`).join("\n") + "\n\nTap one when you've filmed it to clear it.", { reply_markup: kb(rows) });
}

async function ideaDelete(env, chatId, idx) {
  const ideas = await getJSON(env, `${chatId}:ideas`, []);
  ideas.splice(parseInt(idx, 10), 1);
  await putJSON(env, `${chatId}:ideas`, ideas);
  return showIdeas(env, chatId);
}

// ---------- settings ----------

async function ask(env, chatId, what, prompt) {
  await env.LIFE.put(`${chatId}:awaiting`, what);
  return send(env, chatId, `${prompt}\nOr send /cancel.`);
}

async function answer(env, chatId, what, text) {
  await env.LIFE.delete(`${chatId}:awaiting`);
  if (!text) return showMenu(env, chatId);
  if (what === "task") return addTask(env, chatId, text);
  if (what.startsWith("time:")) {
    const m = text.match(/^(\d{1,2})(?:[:.](\d{2}))?$/);
    if (!m || +m[1] > 23 || +(m[2] || 0) > 59) {
      await env.LIFE.put(`${chatId}:awaiting`, what);
      return send(env, chatId, "Send a time like <code>15:30</code>, or /cancel.");
    }
    return applyRemind(env, chatId, what.slice(5), `${m[1].padStart(2, "0")}${(m[2] || "00")}`);
  }
  if (what === "focus") {
    await env.LIFE.put(`${chatId}:focusDraft`, text.slice(0, 60));
    return send(env, chatId, `Focus on <b>${esc(text.slice(0, 60))}</b>. How long?`, {
      reply_markup: kb([[["25 min", "f_len_25"], ["50 min", "f_len_50"], ["90 min", "f_len_90"]], [["Other", "f_custom"], ["Cancel", "f_cancel"]]]),
    });
  }
  if (what === "focuslen") {
    const n = parseInt(text, 10);
    if (!(n >= 1 && n <= 240)) {
      await env.LIFE.put(`${chatId}:awaiting`, what);
      return send(env, chatId, "Send minutes from 1 to 240, for example <code>40</code>, or /cancel.");
    }
    const draft = (await env.LIFE.get(`${chatId}:focusDraft`)) || "Focus";
    return focusStart(env, chatId, null, draft, n);
  }
  if (what === "habit") {
    const habits = await getHabits(env, chatId);
    habits.push({ id: `c${Date.now().toString(36)}`, name: text.slice(0, 30) });
    await putJSON(env, `${chatId}:habits`, habits.slice(0, 10));
    return settings(env, chatId, "s_habits", `Added: ${esc(text.slice(0, 30))}`);
  }
  return showMenu(env, chatId);
}

async function settings(env, chatId, data, note = "") {
  const habits = await getHabits(env, chatId);
  if (data.startsWith("s_rm_")) {
    const i = parseInt(data.slice(5), 10);
    habits.splice(i, 1);
    await putJSON(env, `${chatId}:habits`, habits);
    data = "s_habits";
  }
  if (data === "s_add") return ask(env, chatId, "habit", "Send the new daily habit, for example <code>Read 10 pages</code> or <code>Side income work</code>.");
  if (data === "s_reset") {
    await putJSON(env, `${chatId}:habits`, DEFAULT_HABITS);
    return settings(env, chatId, "s_habits", "Habits reset.");
  }
  if (data === "s_habits" || data === "m_settings") {
    const rows = habits.map((h, i) => [[`Remove: ${h.name}`.slice(0, 60), `s_rm_${i}`]]);
    rows.push([["Add a habit", "s_add"], ["Reset to default", "s_reset"]]);
    rows.push([["Menu", "m_menu"]]);
    const gymNote = env.GYM ? "\nGym is filled in automatically from your gym bot." : "";
    return send(env, chatId, `${note ? note + "\n\n" : ""}<b>Your daily habits</b>\n${habits.map((h) => `• ${esc(h.name)}`).join("\n")}${gymNote}\n\nPlan at 08:00, check-in at 22:00.`, { reply_markup: kb(rows) });
  }
  return showMenu(env, chatId);
}

// ---------- focus timer ----------

function clock(ts) {
  return new Date(ts + 5 * 3600 * 1000).toISOString().slice(11, 16); // Tashkent HH:MM
}
function fmtMin(m) {
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
}
async function focusMinutes(env, chatId, from, to) {
  const log = await getJSON(env, `${chatId}:focuslog`, {});
  let sum = 0;
  for (const [d, list] of Object.entries(log)) if (d >= from && d <= to) for (const x of list) sum += x.mins;
  return sum;
}
async function logFocus(env, chatId, what, mins) {
  if (mins < 1) return;
  const log = await getJSON(env, `${chatId}:focuslog`, {});
  const d = today();
  (log[d] = log[d] || []).push({ what, mins });
  const keep = addDays(d, -60);
  for (const k of Object.keys(log)) if (k < keep) delete log[k];
  await putJSON(env, `${chatId}:focuslog`, log);
}
function runningKb() {
  return kb([[["Stop", "f_stop"], ["+10 min", "f_more"]]]);
}
async function focusTotals(env, chatId) {
  const d = today();
  const t = await focusMinutes(env, chatId, d, d);
  const w = await focusMinutes(env, chatId, weekStart(d), d);
  return `Focus today: ${fmtMin(t)}. This week: ${fmtMin(w)}.`;
}

async function focusStart(env, chatId, msgId, what, mins) {
  const now = Date.now();
  const f = { what, mins, start: now, end: now + mins * 60000 };
  await putJSON(env, `${chatId}:focus`, f);
  await putJSON(env, `${chatId}:focusLast`, { what, mins });
  const text = `<b>Focus: ${esc(what)}</b>\n${mins} min, until ${clock(f.end)}.\nPhone face down. I'll tell you when time is up.`;
  if (msgId) return tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, text, parse_mode: "HTML", reply_markup: runningKb() });
  return send(env, chatId, text, { reply_markup: runningKb() });
}

async function focusAction(env, chatId, msgId, data) {
  const f = await getJSON(env, `${chatId}:focus`, null);
  if (data === "m_focus") {
    if (f && !f.isBreak) {
      const left = Math.max(0, Math.ceil((f.end - Date.now()) / 60000));
      return send(env, chatId, `<b>Focus: ${esc(f.what)}</b>\n${left} min left, until ${clock(f.end)}.`, { reply_markup: runningKb() });
    }
    if (f && f.isBreak) await env.LIFE.delete(`${chatId}:focus`);
    const last = await getJSON(env, `${chatId}:focusLast`, null);
    const totals = await focusTotals(env, chatId);
    if (last) {
      await env.LIFE.put(`${chatId}:awaiting`, "focus");
      return send(env, chatId, `${totals}\n\nWhat are you focusing on? Type it, for example <code>Russian words</code>.`, {
        reply_markup: kb([[[`Again: ${last.what} (${last.mins} min)`.slice(0, 60), "f_again"]], [["Cancel", "f_cancel"]]]),
      });
    }
    return ask(env, chatId, "focus", `${totals}\n\nWhat are you focusing on? Type it, for example <code>Russian words</code>.`);
  }
  if (data.startsWith("f_len_")) {
    const draft = (await env.LIFE.get(`${chatId}:focusDraft`)) || "Focus";
    return focusStart(env, chatId, msgId, draft, parseInt(data.slice(6), 10));
  }
  if (data === "f_custom") return ask(env, chatId, "focuslen", "How many minutes? For example <code>40</code>.");
  if (data === "f_again") {
    await env.LIFE.delete(`${chatId}:awaiting`);
    const last = await getJSON(env, `${chatId}:focusLast`, null);
    if (!last) return focusAction(env, chatId, msgId, "m_focus");
    return focusStart(env, chatId, null, last.what, last.mins);
  }
  if (data === "f_cancel") {
    await env.LIFE.delete(`${chatId}:awaiting`);
    return tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, text: "Cancelled." });
  }
  if (data === "f_more") {
    if (!f || f.isBreak) return send(env, chatId, "No focus running.");
    f.end += 10 * 60000;
    f.mins += 10;
    await putJSON(env, `${chatId}:focus`, f);
    return tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: `<b>Focus: ${esc(f.what)}</b>\nExtended to ${f.mins} min, until ${clock(f.end)}.`, reply_markup: runningKb() });
  }
  if (data === "f_stop") {
    if (!f || f.isBreak) return send(env, chatId, "No focus running.");
    await env.LIFE.delete(`${chatId}:focus`);
    const done = Math.round((Date.now() - f.start) / 60000);
    await logFocus(env, chatId, f.what, done);
    return tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, parse_mode: "HTML", text: `Stopped. <b>${fmtMin(done)}</b> on ${esc(f.what)}.\n${await focusTotals(env, chatId)}`, reply_markup: kb([[["Start again", "f_again"], ["Menu", "m_menu"]]]) });
  }
  if (data === "f_break") {
    const now = Date.now();
    await putJSON(env, `${chatId}:focus`, { what: "Break", isBreak: true, start: now, end: now + 10 * 60000 });
    return tg(env, "editMessageText", { chat_id: chatId, message_id: msgId, text: `Break until ${clock(now + 10 * 60000)}. Stand up, drink water.` });
  }
  return showMenu(env, chatId);
}

// Runs every minute from the cron.
async function focusTick(env, chatId) {
  const f = await getJSON(env, `${chatId}:focus`, null);
  if (!f || Date.now() < f.end) return;
  await env.LIFE.delete(`${chatId}:focus`);
  if (f.isBreak) {
    const last = await getJSON(env, `${chatId}:focusLast`, null);
    return send(env, chatId, "<b>Break is over.</b> Back to work?", {
      reply_markup: kb([[[last ? `Again: ${last.what}`.slice(0, 60) : "Start focus", last ? "f_again" : "m_focus"]], [["Not now", "m_menu"]]]),
    });
  }
  await logFocus(env, chatId, f.what, f.mins);
  return send(env, chatId, `<b>Time's up.</b> ${fmtMin(f.mins)} on ${esc(f.what)}. Good work.\n${await focusTotals(env, chatId)}`, {
    reply_markup: kb([[["10 min break", "f_break"], ["Another round", "f_again"]], [["Menu", "m_menu"]]]),
  });
}

// ---------- today picture ----------

const TODAY_KB = kb([[["Focus", "m_focus"], ["Check-in", "m_check"]], [["Quiz me", "q_start"], ["My tasks", "m_tasks"]], [["Menu", "m_menu"]]]);

async function sendToday(env, chatId, isMorning) {
  const d = today();
  const tasks = sortTasks((await getJSON(env, `${chatId}:tasks`, [])).filter((t) => !t.done));
  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const done = await dayDone(env, chatId, d, habits, gym);
  const list = habits.filter((h) => expected(h, d, gym)).map((h) => ({ name: h.name, ok: !!done[h.id] }));
  const okN = list.filter((h) => h.ok).length;
  const score = list.length ? Math.round((okN / list.length) * 100) : 0;
  const { ru, zh } = await todaysWords(env, chatId, d);
  const idea = await contentIdea(env, chatId);
  const focusToday = await focusMinutes(env, chatId, d, d);
  const focusWeek = await focusMinutes(env, chatId, weekStart(d), d);
  const wd = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"][new Date(Date.parse(d)).getUTCDay()];

  const caption = `${isMorning ? "<b>Good morning, Perfecto.</b> " : "<b>Today</b>, "}${pretty(d)}\n` +
    `${tasks.length ? `Top task: ${esc(tasks[0].text)}` : "No tasks yet. Send me one any time."}\n` +
    `Habits: ${okN}/${list.length} done.${focusToday ? ` Focus: ${fmtMin(focusToday)}.` : ""}`;

  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    const html = todayHTML({
      dateLabel: `${wd} · ${pretty(d).toUpperCase()}`,
      morning: isMorning,
      tasks: tasks.slice(0, 3).map((t) => ({ text: t.text, due: t.due ? dueLabel(t).replace("overdue, was ", "overdue · ") : "", late: !!t.due && t.due < d })),
      more: Math.max(0, tasks.length - 3),
      habits: list, score, okN, ru, zh, idea, focusToday, focusWeek,
    });
    if (await sendPicture(env, chatId, html, 1080, 1350, caption, TODAY_KB)) return;
  }
  return send(env, chatId, await todayText(env, chatId, isMorning), { reply_markup: TODAY_KB });
}

function todayHTML({ dateLabel, morning, tasks, more, habits, score, okN, ru, zh, idea, focusToday, focusWeek }) {
  const a = ACCENT;
  const ring = 2 * Math.PI * 88;
  const tick = `<svg viewBox="0 0 24 24" class="ck"><circle cx="12" cy="12" r="11" fill="${a}"/><path d="M6.5 12.5l3.5 3.5 7.5-8" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const pri = tasks.length
    ? tasks.map((t, i) => `<div class="p"><div class="pn ru">${i + 1}</div><div class="pt">${esc(t.text)}</div>${t.due ? `<div class="chip${t.late ? " late" : ""}">${esc(t.due.toUpperCase())}</div>` : ""}</div>`).join("")
    : `<div class="empty">No tasks yet. Send the bot one any time.</div>`;
  const hab = habits.slice(0, 6).map((h) => `<div class="h">${h.ok ? tick : `<span class="no"></span>`}<span class="${h.ok ? "hd" : ""}">${esc(h.name)}</span></div>`).join("") || `<div class="empty">Rest day.</div>`;
  const fm = (m) => (m >= 60 ? `${Math.floor(m / 60)}<small>H</small> ${m % 60}<small>M</small>` : `${m}<small>MIN</small>`);
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@500;600;700&family=Russo+One&family=Noto+Sans+SC:wght@500;700&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:1080px;height:1350px;overflow:hidden;background:#060608;color:#e8e8ee;font-family:'Rajdhani','Inter',sans-serif;position:relative}
.bg{position:absolute;inset:0;background:radial-gradient(800px 600px at 15% 0%, ${a}22, transparent 60%),radial-gradient(700px 600px at 100% 100%, ${a}18, transparent 60%),
 repeating-linear-gradient(120deg, transparent 0 140px, rgba(255,255,255,.025) 140px 150px, transparent 150px 330px),linear-gradient(160deg,#0d0d12,#050507)}
.art{position:absolute;left:0;top:0;width:500px;height:390px;background:url('${ART}') center top/cover;filter:grayscale(1) brightness(.9);
 -webkit-mask-image:radial-gradient(ellipse 50% 62% at 45% 36%, #000 45%, transparent 100%);mask-image:radial-gradient(ellipse 50% 62% at 45% 36%, #000 45%, transparent 100%)}
.ru{font-family:'Russo One','Inter',sans-serif;font-style:italic}
.silver{background:linear-gradient(180deg,#fff 0%,#c9c9d4 45%,#7d7d8c 100%);-webkit-background-clip:text;color:transparent}
.head{position:absolute;right:56px;top:40px;text-align:right}
.t{font-size:108px;line-height:1}
.date{margin-top:12px;display:inline-block;padding:8px 26px;border:1.5px solid rgba(255,255,255,.18);transform:skewX(-18deg)}
.date span{display:inline-block;transform:skewX(18deg);font-size:24px;color:#d6d6e0;letter-spacing:1px}
.tag{margin-top:14px;font-size:19px;letter-spacing:7px;color:#9a9aa8;font-weight:600;font-style:italic}
.score{position:absolute;right:60px;top:262px;width:130px;height:130px}
.score svg{width:130px;height:130px}
.score .n{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center}
.score .n b{font-size:34px;color:#fff}.score .n i{font-style:normal;font-size:11px;letter-spacing:3px;color:#9a9aa8;font-weight:600}
.box{position:absolute;border:1.5px solid rgba(255,255,255,.14);border-radius:16px;background:rgba(8,8,12,.86);padding:20px 26px;overflow:hidden}
.l{font-size:17px;letter-spacing:4px;color:#9a9aa8;font-weight:700;margin-bottom:12px;display:flex;justify-content:space-between}
.l em{font-style:normal;color:${a}}
.pri{left:40px;right:40px;top:410px;height:228px}
.p{display:flex;align-items:center;gap:18px;height:50px;border-bottom:1px solid rgba(255,255,255,.07)}
.p:last-child{border-bottom:0}
.pn{width:38px;height:38px;flex:none;border-radius:10px;background:${a};color:#fff;display:flex;align-items:center;justify-content:center;font-size:20px;font-style:normal}
.pt{flex:1;font-size:27px;font-weight:700;color:#f0f0f5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chip{flex:none;font-size:15px;letter-spacing:2px;font-weight:700;color:#cfcfe0;border:1.5px solid rgba(255,255,255,.2);border-radius:8px;padding:4px 10px}
.chip.late{color:#ff7a86;border-color:#ff7a8666}
.empty{font-size:24px;color:#8a8a96;font-weight:600}
.hab{left:40px;width:600px;top:658px;height:270px}
.h{display:flex;align-items:center;gap:14px;height:34px;font-size:23px;font-weight:700;color:#cfcfd8}
.h .hd{color:#fff}.ck{width:26px;height:26px;flex:none}
.no{width:24px;height:24px;flex:none;border-radius:50%;border:2px solid rgba(255,255,255,.25)}
.foc{left:660px;right:40px;top:658px;height:270px;text-align:center}
.fv{font-size:72px;color:${a};line-height:1.05;margin-top:18px}.fv small{font-size:26px;margin-left:2px;color:#b9a8ff}
.fx{font-size:20px;color:#9a9aa8;font-weight:600;margin-top:16px;letter-spacing:2px}
.w{top:948px;height:250px}
.wru{left:40px;width:490px}.wzh{left:550px;right:40px}
.wr{display:flex;align-items:baseline;gap:12px;height:37px;white-space:nowrap;overflow:hidden}
.wr b{font-size:25px;color:#fff;font-weight:700}
.wr i{font-style:normal;font-size:17px;color:#8f8fa0;font-weight:600}
.wr span{margin-left:auto;font-size:19px;color:#cfcfd8;font-weight:600;overflow:hidden;text-overflow:ellipsis}
.zh b{font-family:'Noto Sans SC',sans-serif;font-size:26px}
.idea{left:40px;right:40px;top:1218px;height:96px;padding:16px 26px}
.idea .l{margin-bottom:6px}
.it{font-size:21px;line-height:1.25;color:#dcdce6;font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.motto{position:absolute;left:0;right:0;bottom:10px;text-align:center;font-size:15px;letter-spacing:9px;color:#5f5f6c;font-weight:600;font-style:italic}
</style></head><body><div class="bg"></div><div class="art"></div>
<div class="head"><div class="t ru silver">${morning ? "GOOD<br>MORNING" : "TODAY"}</div><div class="date ru"><span>${esc(dateLabel)}</span></div><div class="tag">NO EXCUSES  •  JUST PROGRESS</div></div>
${morning ? "" : `<div class="score"><svg viewBox="0 0 220 220"><circle cx="110" cy="110" r="88" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="16"/>
<circle cx="110" cy="110" r="88" fill="none" stroke="${a}" stroke-width="16" stroke-linecap="round" stroke-dasharray="${(ring * score) / 100} ${ring}" transform="rotate(-90 110 110)"/></svg>
<div class="n"><b class="ru">${score}%</b><i>HABITS</i></div></div>`}
<div class="box pri"><div class="l">TOP 3 PRIORITIES${more ? `<em>+${more} MORE</em>` : ""}</div>${pri}</div>
<div class="box hab"><div class="l">HABITS TODAY<em>${okN}/${habits.length}</em></div>${hab}</div>
<div class="box foc"><div class="l" style="justify-content:center">FOCUS TODAY</div><div class="fv ru">${fm(focusToday)}</div><div class="fx">THIS WEEK: ${esc(fmtMin(focusWeek).toUpperCase())}</div></div>
<div class="box w wru"><div class="l">RUSSIAN</div>${ru.map(([w, t, m]) => `<div class="wr"><b>${esc(w)}</b><i>${esc(t)}</i><span>${esc(m)}</span></div>`).join("")}</div>
<div class="box w wzh zh"><div class="l">CHINESE</div>${zh.map(([w, p, m]) => `<div class="wr"><b>${esc(w)}</b><i>${esc(p)}</i><span>${esc(m)}</span></div>`).join("")}</div>
<div class="box idea"><div class="l">CONTENT IDEA</div><div class="it">${esc(idea || "Film one text-only office video for Regant today.")}</div></div>
<div class="motto">CONSISTENCY  •  RESULTS</div>
</body></html>`;
}

// ---------- weekly picture ----------

async function sendWeek(env, chatId, start) {
  const habits = await getHabits(env, chatId);
  const gym = await gymInfo(env, chatId);
  const log = await getJSON(env, `${chatId}:log`, {});
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const t = today();

  const startD = await getStart(env, chatId);
  let done = 0, total = 0;
  const grid = habits.map((h) => {
    const cells = days.map((d) => {
      if (d > t) return "future";
      if (d < startD && !(h.id === "gym" && gym?.trained(d))) return "future"; // before you started the bot
      if (!expected(h, d, gym)) return "off";
      total++;
      const ok = (log[d] || {})[h.id] || (h.id === "gym" && gym?.trained(d));
      if (ok) done++;
      return ok ? "yes" : "no";
    });
    return { name: h.name, cells, count: cells.filter((c) => c === "yes").length, of: cells.filter((c) => c === "yes" || c === "no").length };
  });
  const score = total ? Math.round((done / total) * 100) : 0;
  const tasks = await getJSON(env, `${chatId}:tasks`, []);
  const tasksDone = tasks.filter((x) => x.done && x.doneAt >= start && x.doneAt <= days[6]).length;
  const quizDays = days.filter((d) => (log[d] || {}).ru || (log[d] || {}).zh).length;
  const streakLines = [];
  for (const h of habits) {
    const s = await streakFor(env, chatId, h, gym, log);
    if (s >= 2) streakLines.push({ name: h.name, s });
  }
  streakLines.sort((a, b) => b.s - a.s);

  const range = `${pretty(days[0])} to ${pretty(days[6])}`;
  const caption = `<b>Discipline Log</b>, ${range}\nScore: <b>${score}%</b> (${done}/${total}). Tasks done: ${tasksDone}.${streakLines[0] ? `\nBest streak: ${esc(streakLines[0].name)}, ${streakLines[0].s} in a row.` : ""}`;
  const nav = kb([[["< Previous week", `w_${addDays(start, -7)}`], ...(addDays(start, 7) <= t ? [["Next week >", `w_${addDays(start, 7)}`]] : [])], [["Menu", "m_menu"]]]);

  if (env.CF_ACCOUNT_ID && env.CF_API_TOKEN) {
    const html = weekHTML({ range, days, grid, score, tasksDone, words: quizDays * WORDS_PER_DAY * 2, streaks: streakLines.slice(0, 3), todayD: t });
    const ok = await sendPicture(env, chatId, html, 1080, 1350, caption, nav);
    if (ok) return;
  }
  const textGrid = grid.map((g) => `${g.cells.map((c) => (c === "yes" ? "■" : c === "no" ? "□" : "·")).join("")}  ${esc(g.name)} ${g.count}/${g.of}`).join("\n");
  return send(env, chatId, `${caption}\n\n<code>${textGrid}</code>`, { reply_markup: nav });
}

function weekHTML({ range, days, grid, score, tasksDone, words, streaks, todayD }) {
  const a = ACCENT;
  const wd = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
  const cell = (c) => c === "yes"
    ? `<svg viewBox="0 0 24 24" class="ck"><circle cx="12" cy="12" r="11" fill="${a}"/><path d="M6.5 12.5l3.5 3.5 7.5-8" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`
    : c === "no" ? `<span class="no"></span>` : c === "off" ? `<span class="off">rest</span>` : `<span class="fu"></span>`;
  const rows = grid.map((g) => `<div class="r"><div class="hn">${esc(g.name)}</div>${g.cells.map((c) => `<div class="c">${cell(c)}</div>`).join("")}<div class="ct">${g.count}/${g.of}</div></div>`).join("");
  const ring = 2 * Math.PI * 88;
  const rowH = Math.max(48, Math.min(74, Math.floor(470 / Math.max(1, grid.length))));
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@500;600;700&family=Russo+One&display=swap" rel="stylesheet">
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{width:1080px;height:1350px;overflow:hidden;background:#060608;color:#e8e8ee;font-family:'Rajdhani','Inter',sans-serif;position:relative}
.bg{position:absolute;inset:0;background:radial-gradient(800px 600px at 15% 0%, ${a}22, transparent 60%),radial-gradient(700px 600px at 100% 100%, ${a}18, transparent 60%),
 repeating-linear-gradient(120deg, transparent 0 140px, rgba(255,255,255,.025) 140px 150px, transparent 150px 330px),linear-gradient(160deg,#0d0d12,#050507)}
.art{position:absolute;left:0;top:0;width:520px;height:400px;background:url('${ART}') center top/cover;filter:grayscale(1) brightness(.9);
 -webkit-mask-image:radial-gradient(ellipse 50% 62% at 45% 36%, #000 45%, transparent 100%);mask-image:radial-gradient(ellipse 50% 62% at 45% 36%, #000 45%, transparent 100%)}
.ru{font-family:'Russo One','Inter',sans-serif;font-style:italic}
.silver{background:linear-gradient(180deg,#fff 0%,#c9c9d4 45%,#7d7d8c 100%);-webkit-background-clip:text;color:transparent}
.head{position:absolute;right:56px;top:46px;text-align:right}
.t{font-size:84px;line-height:.95}
.tag{margin-top:14px;font-size:20px;letter-spacing:7px;color:#b9b9c6;font-weight:600;font-style:italic}
.range{margin-top:18px;display:inline-block;padding:8px 26px;border:1.5px solid rgba(255,255,255,.18);transform:skewX(-18deg)}
.range span{display:inline-block;transform:skewX(18deg);font-size:26px;color:#d6d6e0}
.score{position:absolute;right:70px;top:372px;width:170px;height:170px}
.score svg{width:170px;height:170px}
.score .n{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center}
.score .n b{font-size:48px;color:#fff}.score .n i{font-style:normal;font-size:14px;letter-spacing:3px;color:#9a9aa8;font-weight:600}
.grid{position:absolute;left:40px;right:40px;top:568px;border:1.5px solid rgba(255,255,255,.14);border-radius:16px;background:rgba(8,8,12,.86);overflow:hidden}
.r{display:grid;grid-template-columns:300px repeat(7,1fr) 80px;align-items:center;min-height:${rowH}px;border-bottom:1px solid rgba(255,255,255,.08)}
.r:last-child{border-bottom:0}
.r.h{min-height:54px;background:rgba(255,255,255,.03)}
.r.h div{font-size:19px;color:#d0d0da;text-align:center}
.hn{padding-left:24px;font-size:22px;font-weight:700;color:#ececf2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.c{display:flex;justify-content:center}.ck{width:34px;height:34px}
.no{width:30px;height:30px;border-radius:50%;border:2px solid rgba(255,255,255,.22)}
.off{font-size:14px;letter-spacing:2px;color:#6e6e7a;font-weight:700}
.fu{width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,.12)}
.ct{text-align:center;font-size:22px;color:${a};font-weight:700}
.stats{position:absolute;left:40px;right:40px;bottom:100px;display:flex;gap:20px}
.st{flex:1;border:1.5px solid rgba(255,255,255,.14);border-radius:14px;padding:18px 22px;background:rgba(8,8,12,.86)}
.st .l{font-size:18px;letter-spacing:3px;color:#9a9aa8;font-weight:600}.st .v{font-size:40px;color:${a};margin-top:4px}
.st .x{font-size:18px;color:#cfcfd8;font-weight:600;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.motto{position:absolute;left:0;right:0;bottom:36px;text-align:center;font-size:22px;letter-spacing:10px;color:#8b8b98;font-weight:600;font-style:italic}
</style></head><body><div class="bg"></div><div class="art"></div>
<div class="head"><div class="t ru silver">DISCIPLINE<br>LOG</div><div class="tag">CONSISTENCY  •  RESULTS</div><div class="range ru"><span>${esc(range.toUpperCase())}</span></div></div>
<div class="score"><svg viewBox="0 0 220 220"><circle cx="110" cy="110" r="88" fill="none" stroke="rgba(255,255,255,.1)" stroke-width="16"/>
<circle cx="110" cy="110" r="88" fill="none" stroke="${a}" stroke-width="16" stroke-linecap="round" stroke-dasharray="${(ring * score) / 100} ${ring}" transform="rotate(-90 110 110)"/></svg>
<div class="n"><b class="ru">${score}%</b><i>WEEK SCORE</i></div></div>
<div class="grid"><div class="r h"><div></div>${days.map((d, i) => `<div class="ru" style="${d === todayD ? `color:${a}` : ""}">${wd[i]}<br><span style="font-size:15px;color:#8a8a96">${+d.slice(8)}</span></div>`).join("")}<div></div></div>${rows}</div>
<div class="stats">
 <div class="st"><div class="l">TASKS DONE</div><div class="v ru">${tasksDone}</div></div>
 <div class="st"><div class="l">WORDS PRACTICED</div><div class="v ru">${words}</div><div class="x">Russian + Chinese</div></div>
 <div class="st" style="flex:1.4"><div class="l">TOP STREAK</div><div class="v ru">${streaks[0] ? streaks[0].s : 0}</div><div class="x">${streaks[0] ? esc(streaks[0].name) : "Start one today"}</div></div>
</div>
<div class="motto">NO EXCUSES. JUST PROGRESS.</div>
</body></html>`;
}

async function sendPicture(env, chatId, html, w, h, caption, replyMarkup) {
  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_photo" });
  const key = `img:${await sha(html, 32)}`;
  let png = await env.LIFE.get(key, "arrayBuffer");
  png = png ? new Uint8Array(png) : await screenshot(env, html, w, h);
  if (!png) return false;
  await env.LIFE.put(key, png, { expirationTtl: 60 * 60 * 24 * 14 });
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
  form.append("photo", new Blob([png], { type: "image/png" }), "week.png");
  return (await (await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json()).ok;
}

async function screenshot(env, html, width, height) {
  for (const path of ["browser-run", "browser-rendering", "browser-run"]) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/${path}/screenshot`, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ html, viewport: { width, height, deviceScaleFactor: 1 }, gotoOptions: { waitUntil: "networkidle0", timeout: 20000 } }),
      });
      if (res.ok && (res.headers.get("content-type") || "").startsWith("image/")) return new Uint8Array(await res.arrayBuffer());
      console.log("screenshot failed", path, res.status);
      if (res.status === 429) await new Promise((r) => setTimeout(r, 10000));
    } catch (e) {
      console.log("screenshot error", e && e.message);
    }
  }
  return null;
}

// ---------- helpers ----------

function send(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
}
function kb(rows) {
  return { inline_keyboard: rows.map((row) => row.map(([text, data]) => ({ text, callback_data: data }))) };
}
async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json();
}
async function sha(text, len) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, len);
}
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
