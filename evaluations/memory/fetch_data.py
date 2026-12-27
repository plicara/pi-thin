#!/usr/bin/env python3
"""Fetch the LongMemEval oracle questions into data/ (not committed)."""
from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
URL = "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json"
DEST = ROOT / "data" / "longmemeval_oracle.json"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    DEST.parent.mkdir(parents=True, exist_ok=True)
    if args.force or not DEST.exists():
        print(f"downloading {URL}\n -> {DEST}", flush=True)
        req = urllib.request.Request(URL, headers={"User-Agent": "pi-thin-evaluations/1"})
        with urllib.request.urlopen(req, timeout=120) as resp, open(DEST, "wb") as out:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                out.write(chunk)
    rows = json.loads(DEST.read_text(encoding="utf-8"))
    if not isinstance(rows, list) or len(rows) != 500:
        raise SystemExit(f"unexpected dataset shape in {DEST}: expected 500 questions")
    print(f"ready: {DEST} ({DEST.stat().st_size / 1_000_000:.1f} MB, {len(rows)} questions)")


if __name__ == "__main__":
    main()
