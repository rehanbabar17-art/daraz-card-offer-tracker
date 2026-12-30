#!/usr/bin/env bash
set -euo pipefail

echo "=== Network & Daraz connectivity pre-check from runner ==="
curl -sS -o /dev/null -w "runner_daraz_home=%{http_code} %{size_download}\n" \
  -A "Mozilla/5.0 (Linux; Android 11; Pixel 4) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36" \
  "https://www.daraz.pk/" || true
curl -sS -o /dev/null -w "runner_voucher_center=%{http_code} %{size_download}\n" \
  -A "Mozilla/5.0 (Linux; Android 11; Pixel 4) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36" \
  "https://pages.daraz.pk/wow/gcp/route/daraz/pk/upr/router?hybrid=1&data_prefetch=true&prefetch_replace=1&at_iframe=1&wh_pid=/lazada/channel/pk/voucher/center" || true

python3 -m venv .venv-appium
# shellcheck disable=SC1091
source .venv-appium/bin/activate
python -m pip install --disable-pip-version-check --quiet Appium-Python-Client

# Install verified official Daraz APK/XAPK onto the booted emulator
python scripts/install_daraz_xapk.py

# Clear logcat buffer so crash/WAF diagnostics reflect only this scan
adb logcat -c || true

# Start Appium server cleanly in background and wait until ready
appium --address 127.0.0.1 --port 4723 --log-level error --log /tmp/appium.log >/dev/null 2>&1 &
APPIUM_PID=$!
trap 'kill "$APPIUM_PID" >/dev/null 2>&1 || true' EXIT

for _ in $(seq 1 60); do
  if curl --silent --fail http://127.0.0.1:4723/status >/dev/null; then
    break
  fi
  sleep 2
done
curl --silent --fail http://127.0.0.1:4723/status >/dev/null

python scripts/appium_product_vouchers.py
