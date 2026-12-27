#!/usr/bin/env python3
"""Curate a small deterministic LongMemEval-oracle subset for session recall."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data" / "longmemeval_oracle.json"

# Chosen to cover temporal ordering, multi-session aggregation, knowledge
# updates, and single-session recall. Patterns are deliberately simple and
# checked against the gold answer below.
CURATED = [
    ("gpt4_2655b836", [r"\bgps\b"]),
    ("gpt4_76048e76", [r"\b(?:bike|bicycle)\b"]),
    ("bbf86515", [r"\b4\s*days?\b", r"\bfour\s+days?\b"]),
    ("b5ef892d", [r"\b(?:8|eight)\s*days?\b"]),
    ("e831120c", [r"3\.5\s*weeks?", r"three\s+and\s+a\s+half\s+weeks?", r"3\s+1/2\s*weeks?", r"3\s*½\s*weeks?"]),
    ("gpt4_d84a3211", [r"\$?\s*185\b"]),
    ("6aeb4375", [r"\b(?:4|four)\b"]),
    ("830ce83f", [r"\bsuburbs?\b"]),
    ("89941a93", [r"\b(?:4|four)\b"]),
    ("945e3d21", [r"\b(?:3|three)\s+times\s+(?:a|per)\s+week\b"]),
    ("e47becba", [r"business\s+administration"]),
    ("c4f10528", [r"miss\s+bee"]),
]

# Wrong headline answers seen in runs that also mentioned the right one.
REJECT = {
    "gpt4_d84a3211": [r"\$\s*65\b"],  # leaves out the $120 helmet
    "830ce83f": [r"^\W*chicago\b"],  # the move before the latest one
}


def main():
    data = json.loads(DATA.read_text(encoding="utf-8"))
    by_id = {x["question_id"]: x for x in data}
    tasks = []
    for qid, accept in CURATED:
        if qid not in by_id:
            raise SystemExit(f"missing question {qid}")
        row = by_id[qid]
        matched = any(re.search(p, str(row["answer"]), re.IGNORECASE | re.DOTALL) for p in accept)
        if not matched:
            raise SystemExit(f"accept patterns {accept!r} do not match gold answer {row['answer']!r} for {qid}")
        tasks.append({
            "id": f"lme-{qid}",
            "benchmark": "longmemeval-oracle",
            "question_id": qid,
            "question_type": row["question_type"],
            "question": row["question"],
            "question_date": row["question_date"],
            "expected_answer": row["answer"],
            "accept": accept,
            **({"reject": REJECT[qid]} if qid in REJECT else {}),
        })
    out = ROOT / "tasks_lme.json"
    out.write_text(json.dumps({"tasks": tasks}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {out} with {len(tasks)} tasks")
    for t in tasks:
        print(f"- {t['id']} [{t['question_type']}] {t['question']} => {t['expected_answer']!r}")


if __name__ == "__main__":
    main()
