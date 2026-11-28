"""Sends a short 'today's update' from content.json to every subscriber, with a button that opens the menu."""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

TG_API = f"https://api.telegram.org/bot{os.environ['BOT_TOKEN']}"
BASE = Path(__file__).parent
c = json.loads((BASE / "content.json").read_text(encoding="utf-8"))
chats = json.loads((BASE / "bot_data.json").read_text(encoding="utf-8")).get("chats", [])

hour = (datetime.now(timezone.utc) + timedelta(hours=5)).hour
greeting = "☀️ Morning update" if hour < 15 else "🌙 Evening update"


def first(section):
    items = section.get("items") or []
    return f"{items[0]['title']}\n{items[0]['link']}" if items else "—"


text = (
    f"{greeting} — fresh trends are in!\n\n"
    f"🏗 Regant, top worldwide idea:\n{first(c['regant']['world'])}\n\n"
    f"😂 Perfectorising, easy pick:\n{first(c['perfecto']['easy'])}\n\n"
    f"🚀 Perfectorising, big potential:\n{first(c['perfecto']['hard'])}\n\n"
    f"🎵 Song of the week: {c['regant']['song']['title']}\n\n"
    f"🏆 {c.get('best_today', '')}\n\n"
    "Tap below for everything 👇"
)

for chat_id in chats:
    r = requests.post(f"{TG_API}/sendMessage", json={
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
        "reply_markup": {"inline_keyboard": [[{"text": "📋 Open menu", "callback_data": "open"}]]},
    }, timeout=30).json()
    print(f"sent to {chat_id}: {r.get('ok')} {r.get('description', '')}")
