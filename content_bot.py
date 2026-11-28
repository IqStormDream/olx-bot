"""
Daily content idea bot: sends one @perfectorising idea and one Regant idea
to everyone subscribed in bot_data.json. Ideas never repeat until all are used.
"""

import json
import os
import random
from pathlib import Path

import requests

BOT_TOKEN = os.environ["BOT_TOKEN"]
TG_API = f"https://api.telegram.org/bot{BOT_TOKEN}"
BASE = Path(__file__).parent
IDEAS_FILE = BASE / "ideas.json"
STATE_FILE = BASE / "ideas_state.json"
CHATS_FILE = BASE / "bot_data.json"


def load(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def pick(ideas, used):
    unused = [i for i in range(len(ideas)) if i not in used]
    if not unused:          # all used -> start a new round
        used.clear()
        unused = list(range(len(ideas)))
    idx = random.choice(unused)
    used.append(idx)
    return ideas[idx]


def fmt(title, idea):
    return (
        f"<b>{title}</b>\n"
        f"🎣 Hook: {idea['hook']}\n"
        f"🎬 Format: {idea['format']}\n"
        f"💡 Lesson: {idea['lesson']}"
    )


def main():
    ideas = load(IDEAS_FILE, {})
    state = load(STATE_FILE, {"perfectorising": [], "regant": []})
    chats = load(CHATS_FILE, {}).get("chats", [])
    if not chats:
        print("No subscribers. Send /start to the bot first.")
        return

    p = pick(ideas["perfectorising"], state.setdefault("perfectorising", []))
    r = pick(ideas["regant"], state.setdefault("regant", []))
    text = (
        "☀️ <b>Today's content ideas</b>\n\n"
        + fmt("📱 @perfectorising", p)
        + "\n\n"
        + fmt("🏗 Regant", r)
        + "\n\nFilm it today, post it tonight. 💪"
    )

    for chat_id in chats:
        resp = requests.post(f"{TG_API}/sendMessage",
                             json={"chat_id": chat_id, "text": text, "parse_mode": "HTML"},
                             timeout=30).json()
        print(f"sent to {chat_id}: {resp.get('ok')}")

    STATE_FILE.write_text(json.dumps(state), encoding="utf-8")


if __name__ == "__main__":
    main()
