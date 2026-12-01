#!/usr/bin/env python3
"""
Daraz Card Discount Tracker — Disco.pk Only (https://www.disco.pk/search?q=daraz).

Fetches all Daraz discount pages listed on https://www.disco.pk/search?q=daraz,
extracts every bank card tier, discount %, cap, minimum spend, eligible cards,
valid days, and validity window, and sends daily/intraday ntfy alerts.
"""

import argparse
import html as html_mod
import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

PKT = timezone(timedelta(hours=5))
BASE_DIR = Path(__file__).resolve().parent
DEFAULT_STATE = BASE_DIR / "state" / "daraz_card_state.json"
DEFAULT_NTFY_TOPIC = "darazcardsalesRB17247365Dtqtqtqty"

DISCO_SEARCH_URL = "https://www.disco.pk/search?q=daraz"
DISCO_ORIGIN = "https://www.disco.pk"
MAX_TRUSTED_PERCENT = 90

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

KNOWN_BANK_ALIASES = [
    ("Standard Chartered", ["standard chartered", "scb"]),
    ("Bank AL Habib", ["bank al habib", "al habib", "alhabib", "bahl"]),
    ("Bank of Punjab", ["bank of punjab", "bop"]),
    ("Bank Alfalah", ["bank alfalah", "alfalah", "bafl"]),
    ("Allied Bank", ["allied bank", "abl"]),
    ("Meezan Bank", ["meezan bank", "meezan"]),
    ("Askari Bank", ["askari bank", "askari"]),
    ("HBL Islamic", ["hbl islamic bank", "hbl islamic"]),
    ("HBL", ["habib bank", "hbl bank", "hbl"]),
    ("MCB Islamic", ["mcb islamic bank", "mcb islamic"]),
    ("MCB", ["mcb bank", "mcb"]),
    ("Faysal Bank", ["faysal bank", "faysal", "fbl"]),
    ("Habib Metro Bank", ["habib metropolitan", "habibmetro", "habib metro"]),
    ("Dubai Islamic Bank", ["dubai islamic", "dib"]),
    ("Al Baraka Bank", ["al baraka", "albaraka"]),
    ("BankIslami", ["bankislami", "bank islami"]),
    ("Soneri Bank", ["soneri bank", "soneri"]),
    ("JS Bank", ["js bank"]),
    ("UBL", ["united bank", "ubl"]),
]


def load_json(path):
    p = Path(path)
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_json(path, data):
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def to_disco_relay_url(raw_url):
    parsed = urlparse(raw_url)
    sep = "&" if parsed.query else "?"
    query = f"?{parsed.query}" if parsed.query else ""
    return f"https://www-disco-pk.translate.goog{parsed.path}{query}{sep}_x_tr_sl=es&_x_tr_tl=en&_x_tr_hl=en&_x_tr_pto=wapp"


def is_valid_disco_payload(html, kind):
    if not html or len(html) < 1500:
        return False
    if re.search(r"just a moment|cf-browser-verification|attention required! \| cloudflare", html, re.I):
        return False
    if kind == "search":
        return bool(re.search(r"/discount/[a-zA-Z0-9_-]+", html, re.I))
    return ("offer-block-details" in html) or ("application/ld+json" in html)


def fetch_html_raw(url, timeout=20):
    req = Request(
        url,
        headers={
            "User-Agent": BROWSER_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://www.disco.pk/",
            "Upgrade-Insecure-Requests": "1",
        },
    )
    with urlopen(req, timeout=timeout) as resp:
        return resp.status, resp.read().decode("utf-8", errors="ignore")


def fetch_disco_html(url, kind, timeout=20):
    last_status = 0
    try:
        st, html = fetch_html_raw(url, timeout=timeout)
        last_status = st
        if 200 <= st < 400 and is_valid_disco_payload(html, kind):
            return st, html, "direct"
    except Exception:
        pass

    try:
        relay_url = to_disco_relay_url(url)
        st, html = fetch_html_raw(relay_url, timeout=timeout)
        last_status = st or last_status
        if 200 <= st < 400 and is_valid_disco_payload(html, kind):
            return st, html, "relay"
    except Exception:
        pass

    return last_status, "", "failed" 


def strip_html(raw):
    text = re.sub(r"<[^>]+>", " ", str(raw or ""))
    return re.sub(r"\s+", " ", html_mod.unescape(text)).strip()


def match_bank_name(text):
    if not text:
        return None
    low = text.lower()
    for canonical, aliases in KNOWN_BANK_ALIASES:
        for alias in sorted(aliases, key=len, reverse=True):
            pattern = rf"(?<![a-z0-9]){re.escape(alias)}(?![a-z0-9])"
            if re.search(pattern, low, re.I):
                return canonical
    return None


def parse_days_list(raw):
    low = str(raw or "").lower()
    if any(k in low for k in ("all days", "everyday", "daily")):
        return ["Everyday"]
    ordered = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
    found = [d for d in ordered if re.search(rf"\b{d.lower()}s?\b", low)]
    return found if found else ["Everyday"]


def days_key(days):
    norm = sorted(
        {
            "everyday" if d.strip().lower() in ("all days", "everyday", "daily") else d.strip().lower()
            for d in (days or ["Everyday"])
            if d and d.strip()
        }
    )
    return ",".join(norm) or "everyday"


def extract_detail_urls_from_search(search_html):
    urls = []
    seen = set()
    for m in re.finditer(r"(/discount/[a-zA-Z0-9_-]+)", search_html, re.I):
        full = f"{DISCO_ORIGIN}{m.group(1)}"
        if full not in seen:
            seen.add(full)
            urls.append(full)
    return urls


def parse_disco_detail_page(html, detail_url, now_pkt):
    today_iso = now_pkt.strftime("%Y-%m-%d")
    seller_bank = ""
    valid_through = ""

    for jm in re.findall(r'<script[^>]*type="application/ld\+json"[^>]*>(.*?)</script>', html, re.S | re.I):
        try:
            obj = json.loads(jm)
            if isinstance(obj, dict) and obj.get("@type") == "Offer":
                seller = obj.get("seller")
                if isinstance(seller, dict) and seller.get("name"):
                    seller_bank = str(seller["name"]).strip()
                if obj.get("validThrough"):
                    valid_through = str(obj["validThrough"]).strip()
        except Exception:
            continue

    if valid_through and re.match(r"^\d{4}-\d{2}-\d{2}", valid_through) and valid_through[:10] < today_iso:
        return []

    canonical_bank = (
        match_bank_name(seller_bank)
        or match_bank_name(detail_url.replace("-", " "))
        or seller_bank
        or "Bank Partner"
    )
    is_super_sunday = bool(re.search(r"super[-\s]*sunday", detail_url, re.I) or re.search(r"super[-\s]*sunday", html, re.I))
    section = "Daraz Super Sunday" if is_super_sunday else "Daraz Card Discounts"

    offers = []
    for block in html.split('class="offer-block-details"')[1:]:
        t_m = re.search(r'class="offer-block-title"[^>]*>(.*?)</div>', block, re.S | re.I)
        offer_title = strip_html(t_m.group(1)) if t_m else ""
        pct_m = re.search(r"(\d{1,2})\s*%", offer_title)
        discount_pct = int(pct_m.group(1)) if pct_m else 0
        if discount_pct <= 0 or discount_pct > MAX_TRUSTED_PERCENT:
            continue

        cards = [strip_html(c) for c in re.findall(r'class="card-pill"[^>]*>(.*?)</div>', block, re.S | re.I)]
        cards = [c for c in cards if c]
        desc_lines = [
            re.sub(r"^[•\-*]\s*", "", strip_html(d)).strip()
            for d in re.findall(r'class="desc-line"[^>]*>(.*?)</div>', block, re.S | re.I)
        ]
        desc_lines = [d for d in desc_lines if d]
        desc_joined = f"{offer_title} {' '.join(desc_lines)}"

        min_m = re.search(r"minimum\s+(?:order\s+value|spend)[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)", desc_joined, re.I)
        min_spend = int(min_m.group(1).replace(",", "")) if min_m else 0

        cap_m = (
            re.search(r"(?:capping|maximum[^.]{0,35}?(?:discount|cap))[^0-9]{0,25}(?:PKR|Rs\.?)\s*([0-9,]+)", desc_joined, re.I)
            or re.search(r"maximum\s+(?:PKR|Rs\.?)\s*([0-9,]+)", desc_joined, re.I)
        )
        max_cap = int(cap_m.group(1).replace(",", "")) if cap_m else 0

        valid_days = parse_days_list(desc_joined)
        card_summary = f"{', '.join(cards[:3])} +{len(cards)-3} more" if len(cards) > 3 else ", ".join(cards)
        disp = f"{discount_pct}% OFF" + (f" (Cap PKR {max_cap:,})" if max_cap > 0 else "")
        days_label = ", ".join(valid_days)
        cap_text = f"Cap PKR {max_cap:,}" if max_cap > 0 else "See T&C"
        valid_label = (
            f"Valid until {valid_through[8:10]}/{valid_through[5:7]}/{valid_through[:4]}"
            if len(valid_through) >= 10
            else f"Active ({now_pkt.strftime('%d/%m/%Y')})"
        )

        offers.append({
            "id": f"disco-{re.sub(r'[^a-z0-9]', '', canonical_bank.lower())}-{discount_pct}pct-{days_key(valid_days)}",
            "section": section,
            "issuer": canonical_bank,
            "title": f"{offer_title}" + (f" — {card_summary}" if card_summary else ""),
            "discountPercent": discount_pct,
            "discountDisplay": disp,
            "minSpendPkr": min_spend,
            "maxCapPkr": max_cap,
            "maxCapText": f"{cap_text} · {days_label}" + (f" ({card_summary})" if card_summary else ""),
            "validDays": valid_days,
            "eligibleCards": cards,
            "terms": desc_lines,
            "validityWindow": valid_label,
            "status": "Active on Disco.pk",
            "sourceUrl": detail_url,
        })

    return offers


def offer_fingerprint(o):
    return f"{o['id']}_{o.get('minSpendPkr', 0)}_{o.get('maxCapPkr', 0)}"


def format_offer_line(o):
    parts = [o.get("maxCapText") or ""]
    if o.get("minSpendPkr", 0) > 0:
        parts.append(f"Min Spend PKR {o['minSpendPkr']:,}")
    if o.get("validityWindow"):
        parts.append(o["validityWindow"])
    detail = " · ".join(p for p in parts if p)
    return f"• **{o['issuer']}**: **{o['discountDisplay']}**\n  ↳ {detail}"


def send_ntfy(alerts, default_topic=DEFAULT_NTFY_TOPIC):
    topic = (os.getenv("NTFY_TOPIC") or default_topic).strip()
    if not topic:
        return "ntfy skipped: topic empty"
    server = os.getenv("NTFY_SERVER", "https://ntfy.sh").rstrip("/")
    token = os.getenv("NTFY_TOKEN", "").strip()
    delivered = 0

    for item in alerts:
        raw_title = item.get("title", "Daraz Discounts (Disco.pk)")
        body = item.get("body", "")
        tags = item.get("tags", "credit_card,shopping")
        click_url = item.get("click", DISCO_SEARCH_URL)
        clean_title = raw_title.encode("ascii", "ignore").decode("ascii").strip()

        headers = {
            "Title": clean_title[:120],
            "Priority": "high",
            "Tags": tags,
            "Markdown": "yes",
            "Click": click_url,
            "User-Agent": "daraz-card-offer-tracker/disco-pk-only",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"

        req = Request(
            f"{server}/{topic}",
            data=body.encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urlopen(req, timeout=25) as resp:
                if 200 <= resp.status < 300:
                    delivered += 1
        except Exception as exc:
            print(f"[ERROR] ntfy push failed: {exc}")

    return f"ntfy delivered {delivered}/{len(alerts)} alert(s) to {server}/{topic}"


def main():
    parser = argparse.ArgumentParser(description="Disco.pk Daraz Discount Tracker (https://www.disco.pk/search?q=daraz).")
    parser.add_argument("--state", default=str(DEFAULT_STATE))
    parser.add_argument("--force-notify", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    now_pkt = datetime.now(PKT)
    pkt_date_str = now_pkt.strftime("%Y-%m-%d")
    weekday_str = now_pkt.strftime("%A")
    time_pkt_str = now_pkt.strftime("%H:%M PKT")

    old_state = load_json(args.state)

    st, search_html, search_via = fetch_disco_html(DISCO_SEARCH_URL, "search")
    if not search_html:
        raise SystemExit(f"[CRITICAL] Failed to fetch {DISCO_SEARCH_URL} (HTTP {st}). Keeping prior state untouched.")

    detail_urls = extract_detail_urls_from_search(search_html)
    print(f"[{now_pkt.isoformat()}] Disco.pk Search OK ({search_via}): {len(detail_urls)} Daraz discount page(s) found on {DISCO_SEARCH_URL}")

    raw_offers = []
    for detail_url in detail_urls:
        try:
            d_st, d_html, via = fetch_disco_html(detail_url, "detail")
            if d_html:
                page_offers = parse_disco_detail_page(d_html, detail_url, now_pkt)
                raw_offers.extend(page_offers)
                print(f"  [{d_st}] {len(page_offers)} offer tier(s) ({via}) | {detail_url}")
            else:
                print(f"  [{d_st}] Failed detail page | {detail_url}")
        except Exception as exc:
            print(f"  [ERR] {detail_url}: {exc}")

    if detail_urls and not raw_offers:
        raise SystemExit("[CRITICAL] Found Disco.pk links but extracted 0 valid offers. Keeping prior state untouched.")

    seen_ids = set()
    live_offers = []
    for o in sorted(raw_offers, key=lambda x: (-int(x.get("discountPercent") or 0), x["issuer"].lower())):
        if o["id"] not in seen_ids:
            seen_ids.add(o["id"])
            live_offers.append(o)

    current_fps = sorted(offer_fingerprint(o) for o in live_offers)
    last_notified_date = old_state.get("last_notified_pkt_date", "")
    prev_fps = set(old_state.get("notified_fingerprints", []))
    is_new_pkt_day = last_notified_date != pkt_date_str
    newly_added = [o for o in live_offers if offer_fingerprint(o) not in prev_fps]

    alerts = []
    if args.force_notify or is_new_pkt_day:
        lines = [
            "### 🟢 DARAZ CARD DISCOUNTS (DISCO.PK)",
            f"**{weekday_str.upper()} · {pkt_date_str} ({time_pkt_str})**",
            "",
        ]
        for o in live_offers:
            lines.append(format_offer_line(o))
        lines.extend([
            "",
            f"✅ *Fetched exclusively from {DISCO_SEARCH_URL}*",
            f"👉 {DISCO_SEARCH_URL}",
        ])
        alerts.append({
            "title": f"Daraz Discounts ({len(live_offers)} Offers from Disco.pk) - {weekday_str} {pkt_date_str}",
            "body": "\n".join(lines),
            "tags": "credit_card,shopping",
            "click": DISCO_SEARCH_URL,
        })
    elif newly_added:
        lines = [
            "### 🆕 NEW DARAZ DISCOUNT ON DISCO.PK",
            f"**{weekday_str.upper()} · {pkt_date_str} ({time_pkt_str})**",
            "",
        ]
        for o in newly_added:
            lines.append(format_offer_line(o))
        lines.extend([
            "",
            f"👉 {DISCO_SEARCH_URL}",
        ])
        alerts.append({
            "title": f"New Daraz Discount on Disco.pk ({len(newly_added)}) - {pkt_date_str}",
            "body": "\n".join(lines),
            "tags": "rotating_light,credit_card",
            "click": DISCO_SEARCH_URL,
        })

    if args.dry_run:
        print(f"\n=== DRY RUN: {len(live_offers)} offer tier(s) from {DISCO_SEARCH_URL} ===")
        for idx, a in enumerate(alerts, 1):
            print(f"\n--- ALERT {idx}: {a['title']} ---\n{a['body']}")
        return

    ntfy_result = "no alert needed (already sent today and no new offers)"
    if alerts:
        ntfy_result = send_ntfy(alerts)
    print(f"[{now_pkt.isoformat()}] Notification status: {ntfy_result}")

    new_state = {
        "last_checked_pkt": now_pkt.isoformat(),
        "last_notified_pkt_date": pkt_date_str if (alerts or last_notified_date == pkt_date_str) else last_notified_date,
        "source": DISCO_SEARCH_URL,
        "live_offers_count": len(live_offers),
        "notified_fingerprints": current_fps,
        "live_offers": live_offers,
    }
    save_json(args.state, new_state)


if __name__ == "__main__":
    main()
