"""
OLX.uz MacBook Pro M1 Pro / M2 Pro watcher -> Telegram alerts
GitHub Actions version: runs once per trigger (every ~5 min), saves state to bot_data.json.

The token comes from the repo secret BOT_TOKEN. Never paste it into this file.
"""

import json
import os
import re
import time
from pathlib import Path

import requests

# ================== SETTINGS ==================
SEARCH_QUERIES = [
    "macbook pro m1 pro",
    "macbook pro m2 pro",
    "macbook m1 pro",
    "macbook m2 pro",
]

MIN_PRICE_USD = 300                # skips cases, chargers, parts
MAX_PRICE_USD = 2500
USD_TO_UZS = 12800                 # for listings priced in so'm

EXCLUDE_WORDS = [
    "чехол", "chexol", "case", "zaryad", "заряд", "charger", "adapter",
    "korobka", "коробка", "box only", "запчаст", "zapchast", "matritsa",
    "матрица", "экран", "ekran", "клавиатур", "klaviatura", "batareya",
    "батаре", "наклейк", "stiker", "sumka", "сумка", "ремонт", "remont",
    "max",  # delete this line if you also want M1 Max / M2 Max
]
# ==============================================

BOT_TOKEN = os.environ["BOT_TOKEN"]
TG_API = f"https://api.telegram.org/bot{BOT_TOKEN}"
OLX_API = "https://www.olx.uz/api/v1/offers/"
DATA_FILE = Path(__file__).with_name("bot_data.json")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
        "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    ),
    "Accept": "application/json",
}

CHIP_RE = re.compile(r"\b[mм]\s*([12])\s*[-\s]?\s*(pro|про)\b", re.IGNORECASE)


def load_data():
    if DATA_FILE.exists():
        try:
            return json.loads(DATA_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {"seen": [], "chats": [], "tg_offset": 0, "initialized": False}


def save_data(data):
    data["seen"] = data["seen"][-5000:]
    DATA_FILE.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def tg(method, **params):
    try:
        return requests.post(f"{TG_API}/{method}", json=params, timeout=30).json()
    except Exception as e:
        print(f"[telegram] {method} failed: {e}")
        return {}


def escape(text):
    return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def handle_commands(data):
    resp = tg("getUpdates", offset=data["tg_offset"], timeout=0)
    for upd in resp.get("result", []):
        data["tg_offset"] = upd["update_id"] + 1
        msg = upd.get("message") or {}
        text = (msg.get("text") or "").strip().lower()
        chat_id = (msg.get("chat") or {}).get("id")
        if not chat_id:
            continue
        if text.startswith("/start"):
            if chat_id not in data["chats"]:
                data["chats"].append(chat_id)
            tg("sendMessage", chat_id=chat_id, text=(
                "✅ Subscribed! I'll send new MacBook Pro M1 Pro / M2 Pro listings "
                f"from OLX (${MIN_PRICE_USD}–${MAX_PRICE_USD}). Checks run about every 5–10 min.\n"
                "Send /stop to unsubscribe."))
        elif text.startswith("/stop"):
            if chat_id in data["chats"]:
                data["chats"].remove(chat_id)
            tg("sendMessage", chat_id=chat_id, text="❌ Unsubscribed.")
        elif text.startswith("/status"):
            tg("sendMessage", chat_id=chat_id, text=(
                f"👀 Watching: M1 Pro, M2 Pro\n💰 ${MIN_PRICE_USD}–${MAX_PRICE_USD}\n"
                f"📦 Listings seen: {len(data['seen'])}"))


BROWSER_HEADERS = {
    "User-Agent": HEADERS["User-Agent"],
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9,uz;q=0.8,en;q=0.7",
    "Referer": "https://www.olx.uz/",
}


def fetch_offers(query):
    params = {"offset": 0, "limit": 40, "query": query, "sort_by": "created_at:desc"}
    try:
        r = requests.get(OLX_API, params=params, headers=HEADERS, timeout=30)
        r.raise_for_status()
        return r.json().get("data", [])
    except Exception as e:
        print(f"[olx api] '{query}' failed: {e}")
    return fetch_offers_html(query)


def fetch_offers_html(query):
    """Fallback: read the normal search page and its embedded JSON."""
    url = "https://www.olx.uz/list/q-" + "-".join(query.split()) + "/"
    try:
        r = requests.get(url, params={"search[order]": "created_at:desc"},
                         headers=BROWSER_HEADERS, timeout=30)
        print(f"[olx html] '{query}' -> HTTP {r.status_code}, {len(r.text)} bytes")
        r.raise_for_status()
        m = re.search(r'window\.__PRERENDERED_STATE__\s*=\s*("(?:[^"\\]|\\.)*")', r.text)
        if not m:
            print("[olx html] no embedded data found")
            return []
        state = json.loads(json.loads(m.group(1)))
        ads = ((state.get("listing") or {}).get("listing") or {}).get("ads") or []
        return [html_ad_to_offer(a) for a in ads]
    except Exception as e:
        print(f"[olx html] '{query}' failed: {e}")
        return []


def html_ad_to_offer(ad):
    price = ad.get("price") or {}
    reg = price.get("regularPrice") or {}
    photos = ad.get("photos") or []
    return {
        "id": ad.get("id"),
        "title": ad.get("title", ""),
        "description": ad.get("description", ""),
        "url": ad.get("url", ""),
        "params": [{"key": "price", "value": {
            "label": price.get("displayValue"),
            "value": reg.get("value"),
            "currency": reg.get("currencyCode", ""),
        }}],
        "photos": [{"link": photos[0]}] if photos and isinstance(photos[0], str) else photos,
        "location": {"city": {"name": (ad.get("location") or {}).get("cityName", "")}},
    }


def parse_offer(offer):
    price_label, price_usd = "Price not set", None
    for p in offer.get("params", []):
        if p.get("key") == "price":
            val = p.get("value") or {}
            price_label = val.get("label") or price_label
            amount = val.get("value")
            currency = (val.get("currency") or "").upper()
            if amount:
                price_usd = amount if currency in ("USD", "YE") else amount / USD_TO_UZS
            break
    photos = offer.get("photos") or []
    photo = photos[0].get("link", "").replace("{width}", "800").replace("{height}", "600") if photos else None
    city = ((offer.get("location") or {}).get("city") or {}).get("name", "")
    return {
        "id": str(offer.get("id")),
        "title": offer.get("title", ""),
        "description": offer.get("description", "") or "",
        "url": offer.get("url", ""),
        "price_label": price_label,
        "price_usd": price_usd,
        "photo": photo or None,
        "city": city,
    }


def is_match(item):
    text = f"{item['title']} {item['description']}".lower()
    if "macbook" not in text and "макбук" not in text:
        return False
    if not CHIP_RE.search(text):
        return False
    if any(w in item["title"].lower() for w in EXCLUDE_WORDS):
        return False
    if item["price_usd"] is not None and not (MIN_PRICE_USD <= item["price_usd"] <= MAX_PRICE_USD):
        return False
    return True


def send_listing(data, item):
    caption = (
        f"💻 <b>{escape(item['title'])}</b>\n💰 {escape(item['price_label'])}\n"
        f"📍 {escape(item['city'])}\n🔗 {item['url']}"
    )
    for chat_id in data["chats"]:
        sent = {}
        if item["photo"]:
            sent = tg("sendPhoto", chat_id=chat_id, photo=item["photo"], caption=caption, parse_mode="HTML")
        if not sent.get("ok"):
            tg("sendMessage", chat_id=chat_id, text=caption, parse_mode="HTML")
        time.sleep(1)


def main():
    data = load_data()
    handle_commands(data)

    seen = set(data["seen"])
    new_items, total = [], 0
    for q in SEARCH_QUERIES:
        offers = fetch_offers(q)
        total += len(offers)
        for offer in offers:
            item = parse_offer(offer)
            if not item["id"] or item["id"] in seen:
                continue
            seen.add(item["id"])
            data["seen"].append(item["id"])
            if is_match(item):
                new_items.append(item)
        time.sleep(2)

    print(f"OLX returned {total} listings, {len(new_items)} new matches.")

    if not data.get("initialized"):
        # First run: remember what's already listed, only alert on NEW ones later.
        data["initialized"] = True
        print("First run: saved current listings without sending.")
    else:
        for item in new_items:
            print(f"[new] {item['title']} — {item['price_label']}")
            send_listing(data, item)

    save_data(data)


if __name__ == "__main__":
    main()
