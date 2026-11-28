"""Sends trends/today.md to every subscriber in bot_data.json (split into Telegram-sized parts)."""

import json
import os
from pathlib import Path

import requests

TG_API = f"https://api.telegram.org/bot{os.environ['BOT_TOKEN']}"
BASE = Path(__file__).parent
text = (BASE / "trends" / "today.md").read_text(encoding="utf-8").strip()
chats = json.loads((BASE / "bot_data.json").read_text(encoding="utf-8")).get("chats", [])

parts, current = [], ""
for block in text.split("\n\n"):
    if len(current) + len(block) + 2 > 3800:
        parts.append(current)
        current = ""
    current += block + "\n\n"
if current.strip():
    parts.append(current)

for chat_id in chats:
    for part in parts:
        r = requests.post(f"{TG_API}/sendMessage",
                          json={"chat_id": chat_id, "text": part.strip(),
                                "disable_web_page_preview": False},
                          timeout=30).json()
        print(f"sent to {chat_id}: {r.get('ok')} {r.get('description', '')}")
