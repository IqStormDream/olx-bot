// Perfecto Gym: Telegram gym log bot on a free Cloudflare Worker.
// Setup in Cloudflare (this worker > Settings):
//   Variables and Secrets: BOT_TOKEN (secret) = token of the gym bot from @BotFather
//   Bindings: KV namespace, variable name GYM
//   Trigger events: Cron "0 16 * * *"  (21:00 Tashkent evening check)
// Then open https://<this-worker>.workers.dev/setup once.

const GYM_MENU = [
  [["Trained today", "g_today"]],
  [["Log a lift", "g_lift"]],
  [["This month", "g_month"], ["My PRs", "g_prs"]],
  [["Fix a mistake", "g_fix"]],
];

// Your history from before this bot, added once the first time you use it.
const HISTORY = {
  sessions: 79, // gym sessions in the 7 months before the bot
  months: 7,
  prs: { bench: { kg: 85, reps: 1, date: "before the bot" } },
};

// Different ways of writing the same exercise.
const ALIASES = { "bench press": "bench", "bp": "bench", "squats": "squat", "back squat": "squat", "deadlifts": "deadlift", "dl": "deadlift" };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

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
      return new Response(res.ok ? "Gym bot connected. Open Telegram and send /start" : `Error: ${res.description}`);
    }

    if (url.pathname === "/hook" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== secret) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      ctx.waitUntil(handle(update, env).catch((e) => console.log("error", e)));
      return new Response("ok");
    }

    return new Response("Perfecto Gym is running.");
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
  if (!env.GYM) {
    const chatId = update.message?.chat.id || update.callback_query?.message.chat.id;
    if (chatId) await tg(env, "sendMessage", { chat_id: chatId, text: "Storage isn't set up yet: add the GYM KV binding in Cloudflare." });
    return;
  }

  if (update.message) {
    const chatId = update.message.chat.id;
    await rememberChat(env, chatId);
    const lift = parseLift(update.message.text || "");
    if (lift) await send(env, chatId, await logLift(env, chatId, lift));
    return showMenu(env, chatId);
  }

  const cq = update.callback_query;
  if (!cq) return;
  const chatId = cq.message.chat.id;
  const data = cq.data;
  await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
  await rememberChat(env, chatId);

  if (data === "g_menu") return showMenu(env, chatId);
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

async function rememberChat(env, chatId) {
  const chats = JSON.parse((await env.GYM.get("chats")) || "[]");
  if (!chats.includes(chatId)) {
    chats.push(chatId);
    await env.GYM.put("chats", JSON.stringify(chats));
  }
  if (!(await env.GYM.get(`${chatId}:seeded`))) {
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

async function markDay(env, chatId, kind) {
  const days = await getJSON(env, `${chatId}:days`, {});
  if (days[today()] !== "gym") days[today()] = kind;
  await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
  return days;
}

function stats(days) {
  const t = today();
  const gymDays = Object.keys(days).filter((d) => days[d] === "gym").sort();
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

async function gymAction(env, chatId, action) {
  if (action === "g_today") {
    const s = stats(await markDay(env, chatId, "gym"));
    return `Logged today (${prettyDate(today())}) as a gym day.\nThis week: ${plural(s.thisWeek.length, "session")}. This month: ${plural(s.thisMonth.length, "session")}.\nWeekly streak: ${plural(s.streak, "week")} in a row.`;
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
    return "<b>Personal records</b>\n" + names.map((n) => `${esc(n)}: ${prs[n].kg} kg x ${prs[n].reps} (${prettyDate(prs[n].date)})`).join("\n");
  }
  return "Unknown action.";
}

async function logLift(env, chatId, lift) {
  await markDay(env, chatId, "gym");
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
    rows.push(recent.slice(i, i + 2).map((d) => [`Remove ${prettyDate(d)}${days[d] === "rest" ? " (rest)" : ""}`, `del_${d}`]));
  }
  rows.push([["Remove last lift", "g_undolift"]]);
  rows.push([["Back", "g_menu"]]);
  const text = recent.length ? "Which one was a mistake? Tap a day to remove it, or remove the last lift you sent." : "No days logged yet. You can still remove the last lift.";
  return send(env, chatId, text, { reply_markup: keyboard(rows) });
}

async function removeDay(env, chatId, date) {
  const days = await getJSON(env, `${chatId}:days`, {});
  if (!days[date]) return `${prettyDate(date)} wasn't logged.`;
  delete days[date];
  await env.GYM.put(`${chatId}:days`, JSON.stringify(days));
  const s = stats(days);
  return `Removed ${prettyDate(date)}. This month now: ${plural(s.thisMonth.length, "session")}.`;
}

async function undoLift(env, chatId) {
  const lifts = await getJSON(env, `${chatId}:lifts`, []);
  const last = lifts.pop();
  if (!last) return "No lifts to remove.";
  await env.GYM.put(`${chatId}:lifts`, JSON.stringify(lifts));
  // rebuild PRs from the remaining log
  const prs = JSON.parse(JSON.stringify(HISTORY.prs));
  for (const l of lifts) {
    const p = prs[l.name];
    if (!p || l.kg > p.kg || (l.kg === p.kg && l.reps > p.reps)) prs[l.name] = { kg: l.kg, reps: l.reps, date: l.date };
  }
  await env.GYM.put(`${chatId}:prs`, JSON.stringify(prs));
  return `Removed: ${esc(last.name)} ${last.kg} kg x ${last.reps} (${prettyDate(last.date)}).`;
}

// ---------- calendar picture ----------

async function sendCalendar(env, chatId, ym) {
  const days = await getJSON(env, `${chatId}:days`, {});
  const [y, m] = ym.split("-").map(Number);
  const attended = Object.keys(days).filter((d) => d.startsWith(ym) && days[d] === "gym");
  const rest = Object.keys(days).filter((d) => d.startsWith(ym) && days[d] === "rest");
  const png = await calendarPNG(y, m, new Set(attended.map((d) => +d.slice(8))), new Set(rest.map((d) => +d.slice(8))), ym === today().slice(0, 7) ? +today().slice(8) : 0);

  const s = stats(days);
  let caption = `<b>${MONTHS[m - 1]} ${y}</b>: ${plural(attended.length, "session")}`;
  if (ym === today().slice(0, 7)) caption += `\nThis week: ${s.thisWeek.length}. Weekly streak: ${plural(s.streak, "week")}.`;
  const before = parseInt((await env.GYM.get(`${chatId}:prev`)) || "0", 10);
  caption += `\nTotal all time: ${s.gymDays.length + before}` + (before ? ` (${before} before the bot, ${s.gymDays.length} since).` : ".");

  const prev = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  const nav = [[[`< ${MONTHS[+prev.slice(5) - 1].slice(0, 3)}`, `cal_${prev}`]]];
  if (next <= today().slice(0, 7)) nav[0].push([`${MONTHS[+next.slice(5) - 1].slice(0, 3)} >`, `cal_${next}`]);
  nav.push([["Menu", "g_menu"]]);

  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("reply_markup", JSON.stringify(keyboard(nav)));
  form.append("photo", new Blob([png], { type: "image/png" }), "calendar.png");
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendPhoto`, { method: "POST", body: form });
  const json = await res.json();
  if (!json.ok) await send(env, chatId, caption + `\nDays: ${attended.map((d) => +d.slice(8)).join(", ") || "none"}`, { reply_markup: keyboard(nav) });
}

// 5x7 pixel font for the characters the calendar needs.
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

// palette: 0 background, 1 empty day, 2 gym day (brand blue), 3 dark text, 4 white text, 5 rest day, 6 muted text, 7 today outline
const PALETTE = [[255, 255, 255], [241, 243, 246], [37, 99, 235], [30, 35, 45], [255, 255, 255], [226, 232, 240], [140, 148, 160], [15, 23, 42]];

async function calendarPNG(year, month, gym, rest, todayNum) {
  const cell = 64, gap = 6, pad = 16, headH = 40, cols = 7;
  const first = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7; // Monday = 0
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const rows = Math.ceil((first + daysInMonth) / 7);
  const W = pad * 2 + cols * cell + (cols - 1) * gap;
  const H = pad * 2 + headH + rows * cell + (rows - 1) * gap;
  const px = new Uint8Array(W * H); // palette indexes, 0 = background

  const rect = (x, y, w, h, c) => {
    for (let j = y; j < y + h; j++) px.fill(c, j * W + x, j * W + x + w);
  };
  const text = (str, cx, cy, scale, c) => {
    const w = str.length * 6 * scale - scale;
    let x0 = Math.round(cx - w / 2);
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
    const bg = gym.has(d) ? 2 : rest.has(d) ? 5 : 1;
    rect(x, y, cell, cell, bg);
    text(String(d), x + cell / 2, y + cell / 2, 3, gym.has(d) ? 4 : 3);
  }
  return encodePNG(W, H, px);
}

async function encodePNG(w, h, px) {
  const raw = new Uint8Array((w + 1) * h);
  for (let y = 0; y < h; y++) raw.set(px.subarray(y * w, (y + 1) * w), y * (w + 1) + 1); // filter byte 0 per row
  const idat = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 3, 0, 0, 0], 8); // 8-bit, palette
  const plte = new Uint8Array(PALETTE.flat());
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("PLTE", plte), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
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

async function webhookSecret(token) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`hook:${token}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
