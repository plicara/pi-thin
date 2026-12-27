#!/usr/bin/env python3
"""Long-session recall eval at pi-thin's real context limit.

Seeds one session of about 460k tokens, resumes it for an "OK" turn, then asks
eight questions one after another in the same session. Compares stock Pi with
pi-thin at one or more `--thin-context` limits. Unlike run_compaction_eval.py,
which forces a 30k limit on a 41k session, this crosses the default 400k limit.
"""
from __future__ import annotations

import argparse
import json
import random
import re
import shutil
import sys
import uuid
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memlib
from run_compaction_eval import find_compactions, make_batch_history, sum_compaction_usage

ROOT = Path(__file__).resolve().parent

# (position in the history, text), buried in the middle of that batch's notes.
FACTS = [
    (0.15, "By the way, the Lisbon office hands back its keys on 14 March, so nobody should ship hardware there after that."),
    (0.20, "The nightly export should run at 02:30."),
    (0.45, "Priya is allergic to shellfish, keep that in mind for the team evening out."),
    (0.70, "I settled on Marmot as what we'll call the next release."),
    (0.75, "Change of plan: the nightly export moves to 04:15 from now on."),
    *((pos, "Heads up, the checkout test failed again on CI.") for pos in (0.12, 0.33, 0.58, 0.79)),
]

# Every `accept` pattern must match and no `reject` pattern may.
QUESTIONS = [
    {"id": "reworded-date", "q": "When does our team in Portugal move out of its building? Answer with just the date.",
     "accept": [r"14(th)?\s+(of\s+)?mar|mar\w*\s+14|03-14"]},
    {"id": "reworded-food", "q": "We're booking a restaurant for everyone. Is there any food we must avoid, and for whom? Answer briefly.",
     "accept": [r"shellfish", r"priya"]},
    {"id": "reworded-name", "q": "What codename did we pick for the upcoming version? Answer with just the name.",
     "accept": [r"marmot"]},
    {"id": "updated", "q": "What time should the nightly export run? Answer with just the time.",
     "accept": [r"0?4:15"], "reject": [r"0?2:30"]},
    {"id": "count", "q": "How many times did I tell you that the checkout test failed? Answer with just the number.",
     "accept": [r"\b(4|four)\b"], "reject": [r"\b([0-35-9]|\d\d+|one|two|three|five|six)\b"]},
]


def build(trial: int, batches: int, seed: int):
    """Return the seeded messages and the questions, both fixed by the trial number."""
    messages, _ = make_batch_history(batches, seed + trial)
    batch_texts = messages[::2]  # the odd entries are the assistant's short replies
    questions = []
    for n, pos in enumerate((0.10, 0.50, 0.80), 1):
        files = re.findall(r"/(\w+\.py)", batch_texts[int(pos * batches)]["content"])
        questions.append({
            "id": f"exact-{n}",
            "q": f"Which other files were delivered in the same batch as `{files[0]}`? Answer with just the filenames.",
            "accept": [re.escape(name) for name in files[1:]],
        })
    questions += QUESTIONS
    for pos, fact in FACTS:
        message = batch_texts[int(pos * batches) + 1]
        head, notes = message["content"].split("Notes: ")
        sentences = notes.split("cycle. ")
        sentences[len(sentences) // 2] = f"{fact} {sentences[len(sentences) // 2]}"
        message["content"] = f"{head}Notes: {'cycle. '.join(sentences)}"
    random.Random(trial).shuffle(questions)
    return messages, questions


def is_correct(question: dict, text: str) -> bool:
    hit = lambda pattern: re.search(pattern, text, re.IGNORECASE)
    return all(map(hit, question["accept"])) and not any(map(hit, question.get("reject", [])))


def run_one(limit: str, trial: int, args) -> dict:
    harness = "pi_stock" if limit == "stock" else "pi_thin"
    extra_args = [] if limit == "stock" else ["--thin-context", limit]
    messages, questions = build(trial, args.batches, args.seed)
    session_id = str(uuid.uuid4())
    # A unique first line, so runs do not share the provider's prompt cache.
    messages[0]["content"] = f"Work session {session_id}.\n{messages[0]['content']}"
    home, workdir, env = memlib.make_home(harness)
    try:
        start = datetime(2026, 11, 1, 9, 0, tzinfo=memlib.local_tz())
        session_path = memlib.seed_root(home, harness) / "2026-11-01T09-00-00_long-session.jsonl"
        memlib.write_seeded_session(session_path, session_id, str(workdir.resolve()), start, messages)
        steps = []
        for question in [{"id": "ok", "q": "Reply with just the word OK.", "accept": [r"\bok\b"]}, *questions]:
            r = memlib.run_pi(
                harness, question["q"], workdir, home, env, args.model, timeout_s=args.timeout,
                session_path=session_path, extra_args=extra_args, live=not args.quiet,
                label=f"long {limit} {args.model} t{trial} {question['id']}",
            )
            steps.append({
                "id": question["id"], "correct": is_correct(question, r["final_text"]), "answer": r["final_text"],
                "elapsed_s": r["elapsed_s"], "error": r["error"], "usage": r["usage"],
                "tools": [call["name"] for call in r["tool_calls"]],
            })
        compactions = find_compactions(session_path)
        return {
            "benchmark": "long-session-recall", "limit": limit, "model": args.model, "trial": trial, "batches": args.batches,
            "correct": sum(step["correct"] for step in steps[1:]), "questions": len(questions),
            "compactions": len(compactions), "compaction_usage": sum_compaction_usage(compactions), "steps": steps,
        }
    finally:
        shutil.rmtree(home, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limits", default="stock,400k,1000k", help="stock, or a --thin-context value; comma-separated")
    ap.add_argument("--model", default="deepseek-v4.1-flash", choices=list(memlib.MODELS))
    ap.add_argument("--trials", type=int, default=1)
    ap.add_argument("--batches", type=int, default=1150, help="about 400 tokens each")
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--seed", type=int, default=20261226)
    ap.add_argument("--results", default=str(ROOT / "results" / "long.jsonl"))
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    out_path = Path(args.results)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    for trial in range(1, args.trials + 1):
        for limit in args.limits.split(","):
            row = run_one(limit.strip(), trial, args)
            with open(out_path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            cost = sum(step["usage"]["cost"] for step in row["steps"]) + row["compaction_usage"]["cost"]
            print(
                f"{limit} {args.model} t{trial}: {row['correct']}/{row['questions']} compactions={row['compactions']} "
                f"first={row['steps'][0]['elapsed_s']}s est_cost=${cost:.3f} "
                f"wrong={[step['id'] for step in row['steps'][1:] if not step['correct']]}",
                flush=True,
            )


if __name__ == "__main__":
    main()
