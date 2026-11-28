"""Sends a short update from content.json to every subscriber, with a button that opens the menu."""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

TG_API = f"https://api.telegram.org/bot{os.environ['BOT_TOKEN']}"
BASE = Path(__file__).parent
c = json.loads((BASE / "content.json").read_text(encoding="utf-8"))
chats = json.loads((BASE / "bot_data.json").read_text(encoding="utf-8")).get("chats", [])
s = c["sections"]

hour = (datetime.now(timezone.utc) + timedelta(hours=5)).hour
greeting = "Morning update" if hour < 15 else "Evening update"


def first(key):
    items = s.get(key, {}).get("items") or []
    if not items:
        return "-"
    it = items[0]
    return f"{it['title']}\n{it['link']}" if it.get("link") else it["title"]


text = (
    f"{greeting}: fresh trends are in.\n\n"
    f"Regant, top worldwide idea:\n{first('world')}\n\n"
    f"Regant, office text video:\n{first('office')}\n\n"
    f"Perfectorising, easy pick:\n{first('easy')}\n\n"
    f"Perfectorising, big potential:\n{first('hard')}\n\n"
    f"Song of the week: {first('song').splitlines()[0]}\n\n"
    f"Best to film today: {c.get('best_today', '')}"
)

for chat_id in chats:
    r = requests.post(f"{TG_API}/sendMessage", json={
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": True,
        "reply_markup": {"inline_keyboard": [[{"text": "Open menu", "callback_data": "open"}]]},
    }, timeout=30).json()
    print(f"sent to {chat_id}: {r.get('ok')} {r.get('description', '')}")
