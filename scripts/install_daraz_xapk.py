#!/usr/bin/env python3
"""Download, verify, and sideload the official Daraz Android app (com.daraz.android) onto the emulator."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

DOWNLOAD_URL = (
    "https://d.apkpure.com/b/XAPK/com.daraz.android"
    "?versionCode=571&nc=arm64-v8a&sv=21"
)
LATEST_XAPK_URL = "https://d.apkpure.com/b/XAPK/com.daraz.android?version=latest"
EXPECTED_SHA256 = "f6f6d3b23d94151736a308525e08a9c4a4c30d58c64ff1eafb25605288d82736"
EXPECTED_CERT_SHA1 = "89abd17cc4543c48c7eb2ab0e4d70c04950dd47f"
EXPECTED_PACKAGE = "com.daraz.android"
EXPECTED_VERSION = "9.41.0"
EXPECTED_VERSION_CODE = "571"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

APK_FILES = [
    "com.daraz.android.apk",
    "config.arm64_v8a.apk",
    "config.mdpi.apk",
]


def open_range(url: str, start: int, end: int, timeout: int = 45):
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Range": f"bytes={start}-{end}"},
    )
    return urllib.request.urlopen(request, timeout=timeout)


def download_pinned_xapk(destination: Path) -> None:
    with open_range(DOWNLOAD_URL, 0, 0) as response:
        content_range = response.headers.get("Content-Range", "")
        if response.status != 206 or "/" not in content_range:
            raise RuntimeError(f"APKPure did not return a valid range response: {response.status}")
        resolved_url = response.geturl()
        total_size = int(content_range.rsplit("/", 1)[1])
        if response.read() != b"P":
            raise RuntimeError("APKPure response did not begin with an XAPK ZIP signature")

    chunk_size = 512 * 1024
    start = 0
    with destination.open("wb") as output:
        while start < total_size:
            end = min(start + chunk_size - 1, total_size - 1)
            expected_range = f"bytes {start}-{end}/{total_size}"
            for attempt in range(5):
                try:
                    with open_range(resolved_url, start, end) as response:
                        body = response.read()
                        actual_range = response.headers.get("Content-Range", "")
                        if (
                            response.status != 206
                            or actual_range != expected_range
                            or len(body) != end - start + 1
                        ):
                            raise RuntimeError(
                                f"Unexpected XAPK range at {start}: "
                                f"status={response.status}, range={actual_range}, bytes={len(body)}"
                            )
                    output.write(body)
                    output.flush()
                    start = end + 1
                    if start % (10 * 1024 * 1024) < chunk_size or start == total_size:
                        print(f"Downloaded Daraz XAPK: {start}/{total_size} bytes", flush=True)
                    break
                except Exception:
                    if attempt == 4:
                        raise
                    time.sleep(attempt + 1)

    digest = hashlib.sha256(destination.read_bytes()).hexdigest()
    if digest != EXPECTED_SHA256:
        raise RuntimeError(
            f"XAPK SHA-256 mismatch: expected {EXPECTED_SHA256}, received {digest}"
        )


def download_via_apkeep(root: Path) -> Path:
    apkeep_bin = shutil.which("apkeep")
    if not apkeep_bin:
        apkeep_url = (
            "https://github.com/EFForg/apkeep/releases/download/1.1.0/"
            "apkeep-x86_64-unknown-linux-gnu"
        )
        local_bin = root / "apkeep"
        req = urllib.request.Request(apkeep_url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=60) as r:
            local_bin.write_bytes(r.read())
        local_bin.chmod(0o755)
        apkeep_bin = str(local_bin)

    for source in ("apk-pure", "huawei-app-gallery"):
        out_dir = root / f"apkeep-{source}"
        out_dir.mkdir(parents=True, exist_ok=True)
        res = subprocess.run(
            [apkeep_bin, "-a", EXPECTED_PACKAGE, "-d", source, str(out_dir)],
            check=False,
            capture_output=True,
            text=True,
            timeout=180,
        )
        print(f"apkeep ({source}) rc={res.returncode}: {res.stdout.strip()} {res.stderr.strip()}", flush=True)
        for ext in ("*.xapk", "*.apks", "*.apk"):
            matches = sorted(out_dir.glob(ext))
            if matches:
                return matches[0]

    raise RuntimeError("apkeep failed to download Daraz from apk-pure and huawei-app-gallery")


def download_via_aptoide(root: Path) -> Path:
    api_url = f"https://ws75.aptoide.com/api/7/apps/search?query={EXPECTED_PACKAGE}&limit=5"
    req = urllib.request.Request(api_url, headers={"User-Agent": USER_AGENT})
    data = json.loads(urllib.request.urlopen(req, timeout=30).read().decode("utf-8"))
    for item in data.get("datalist", {}).get("list", []):
        if item.get("package") == EXPECTED_PACKAGE:
            apk_url = (item.get("file") or {}).get("path")
            if apk_url:
                dest = root / "daraz-aptoide.apk"
                with urllib.request.urlopen(urllib.request.Request(apk_url, headers={"User-Agent": USER_AGENT}), timeout=120) as r:
                    dest.write_bytes(r.read())
                print(f"Downloaded fallback Aptoide APK ({item.get('file', {}).get('vername')}): {dest.stat().st_size} bytes", flush=True)
                return dest
    raise RuntimeError("Aptoide fallback did not return com.daraz.android")


def signer_sha1(apk_path: Path, temp_dir: Path) -> str:
    with zipfile.ZipFile(apk_path) as apk:
        cert_files = [
            name for name in apk.namelist()
            if name.upper().startswith("META-INF/") and (name.upper().endswith(".RSA") or name.upper().endswith(".DSA"))
        ]
        if not cert_files:
            raise RuntimeError(f"No APK signing certificate found in {apk_path.name}")
        rsa_path = temp_dir / f"{apk_path.stem}.rsa"
        pem_path = temp_dir / f"{apk_path.stem}.pem"
        rsa_path.write_bytes(apk.read(cert_files[0]))
    subprocess.run(
        ["openssl", "pkcs7", "-inform", "DER", "-in", str(rsa_path), "-print_certs", "-out", str(pem_path)],
        check=True,
        capture_output=True,
        text=True,
    )
    result = subprocess.run(
        ["openssl", "x509", "-in", str(pem_path), "-noout", "-fingerprint", "-sha1"],
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip().split("=", 1)[-1].replace(":", "").lower()


def extract_apks(archive_path: Path, temp_dir: Path) -> list[Path]:
    if archive_path.suffix.lower() == ".apk":
        return [archive_path]

    with zipfile.ZipFile(archive_path) as xapk:
        bad_entry = xapk.testzip()
        if bad_entry:
            raise RuntimeError(f"Corrupt archive entry: {bad_entry}")

        extracted: list[Path] = []
        if "manifest.json" in xapk.namelist():
            meta = json.loads(xapk.read("manifest.json"))
            print(
                f"XAPK manifest: pkg={meta.get('package_name')} ver={meta.get('version_name')} code={meta.get('version_code')}",
                flush=True,
            )
            for sp in meta.get("split_apks", []):
                fname = sp.get("file")
                if not fname or fname not in xapk.namelist():
                    continue
                if "armeabi" in fname or "x86" in fname and "x86_64" not in fname:
                    continue
                out_p = temp_dir / Path(fname).name
                out_p.write_bytes(xapk.read(fname))
                extracted.append(out_p)
        else:
            for member in xapk.namelist():
                if member.lower().endswith(".apk"):
                    out_p = temp_dir / Path(member).name
                    out_p.write_bytes(xapk.read(member))
                    extracted.append(out_p)

        if not extracted:
            raise RuntimeError(f"No APK files found inside {archive_path.name}")
        return extracted


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="daraz-apk-") as temporary:
        root = Path(temporary)
        package_file: Path | None = None

        xapk_path = root / "daraz-9.41.0.xapk"
        try:
            download_pinned_xapk(xapk_path)
            package_file = xapk_path
        except Exception as exc:
            print(f"Pinned APKPure download unavailable ({exc}); trying apkeep...", flush=True)
            try:
                package_file = download_via_apkeep(root)
            except Exception as exc2:
                print(f"apkeep unavailable ({exc2}); trying Aptoide fallback...", flush=True)
                package_file = download_via_aptoide(root)

        extracted = extract_apks(package_file, root)
        for apk_path in extracted:
            signer = signer_sha1(apk_path, root)
            if signer != EXPECTED_CERT_SHA1:
                raise RuntimeError(
                    f"Daraz signer mismatch for {apk_path.name}: "
                    f"expected {EXPECTED_CERT_SHA1}, received {signer}"
                )
        print(f"Verified official Daraz signing certificate across {len(extracted)} APK file(s).", flush=True)

        abi_list = subprocess.run(
            ["adb", "shell", "getprop", "ro.product.cpu.abilist"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        print(f"Emulator CPU ABIs: {abi_list}", flush=True)

        if len(extracted) == 1:
            subprocess.run(["adb", "install", "-r", str(extracted[0])], check=True)
        else:
            subprocess.run(
                ["adb", "install-multiple", "-r", *(str(p) for p in extracted)],
                check=True,
            )

        installed = subprocess.run(
            ["adb", "shell", "pm", "path", EXPECTED_PACKAGE],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        if "package:" not in installed:
            raise RuntimeError("Daraz installation returned success but package manager cannot find it")
        print(f"Installed {EXPECTED_PACKAGE} cleanly on Android emulator.", flush=True)


if __name__ == "__main__":
    main()
