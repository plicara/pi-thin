#!/usr/bin/env python3
"""Forced-compaction recall eval for pi-thin.

Seeds a long current session (many realistic delivery batches), resumes it for
one trivial turn to make pi-thin's context cap compact older history, then
resumes again and asks for a detail planted in an old batch. The raw detail is
still only in the session log, so recovery requires log_search/log_read (or
direct bash access to session files, which is also measured).
"""
from __future__ import annotations

import argparse
import json
import random
import re
import shutil
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memlib

ROOT = Path(__file__).resolve().parent

PLANTED_FILE = "vault_manifest_7b3c.py"
PLANTED_PARTNERS = ["kestrel_ledger_4a9c.py", "saffron_router_e2b7.py"]
PLANTED_BATCH = 7

ADJS = [
    "amber", "basalt", "cobalt", "dusk", "ember", "flint", "garnet", "harbor",
    "indigo", "jasper", "kelp", "lattice", "mesa", "nimbus", "ochre", "prairie",
    "quartz", "ripple", "slate", "tundra", "umber", "velvet", "willow", "zenith",
]
NOUNS = [
    "anchor", "beacon", "canopy", "delta", "ember", "forge", "gateway", "harbor",
    "index", "journal", "kernel", "ledger", "matrix", "notch", "outpost", "pivot",
    "queue", "relay", "sensor", "ticker", "upland", "vector", "window", "yield",
]


def make_batch_history(n_batches: int = 100, seed: int = 20261226):
    rng = random.Random(seed)
    reserved = {PLANTED_FILE, *PLANTED_PARTNERS}
    used = set(reserved)
    start = datetime(2026, 11, 1, 9, 0, tzinfo=memlib.local_tz())
    messages = []
    planted_text = ""
    idx = 0
    for b in range(1, n_batches + 1):
        files = []
        if b == PLANTED_BATCH:
            files = [PLANTED_FILE] + list(PLANTED_PARTNERS)
            rng.shuffle(files)
        else:
            count = rng.randint(3, 5)
            while len(files) < count:
                name = f"{rng.choice(ADJS)}_{rng.choice(NOUNS)}_{rng.randrange(0x10000):04x}.py"
                if name in used:
                    continue
                used.add(name)
                files.append(name)
        lines = [
            f"Delivery batch {b:03d} arrived at {(start + timedelta(minutes=idx * 4)).strftime('%Y-%m-%d %H:%M')}.",
            "Files in this batch:",
        ]
        for f in files:
            lines.append(
                f"- src/{rng.choice(['ingest', 'routing', 'audit', 'storage', 'ui'])}/{f} "
                f"({rng.randint(60, 420)} lines, {rng.randint(2, 18)}.{rng.randint(0,9)} KB): "
                f"{rng.choice(ADJS)} {rng.choice(NOUNS)} module updated during the {rng.choice(['morning', 'afternoon', 'evening'])} pass."
            )
        # Noisy, incidental notes make the batch text large enough to force shedding.
        notes = []
        for _ in range(rng.randint(7, 10)):
            notes.append(
                f"{rng.choice(ADJS)} {rng.choice(NOUNS)} follow-up with the {rng.choice(['parser', 'scheduler', 'cache', 'router', 'audit'])} team; "
                f"checked {rng.randint(2, 19)} edge cases and left {rng.randint(0, 4)} items for the next review cycle."
            )
        lines.append("Notes: " + " ".join(notes))
        text = "\n".join(lines)
        if b == PLANTED_BATCH:
            planted_text = text
        messages.append({"role": "user", "content": text})
        idx += 1
        messages.append({
            "role": "assistant",
            "content": (
                f"Batch {b:03d} received and processed: {len(files)} files reviewed, "
                f"notes folded into the work log."
            ),
        })
        idx += 1
    return messages, planted_text


def find_compactions(session_path: Path):
    compactions = []
    if not session_path.exists():
        return compactions
    for line in session_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("type") == "compaction":
            compactions.append(entry)
    return compactions


def sum_compaction_usage(compactions):
    total = {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "cost": 0.0}
    for comp in compactions:
        u = comp.get("usage") or {}
        total["input"] += int(u.get("input") or 0)
        total["output"] += int(u.get("output") or 0)
        total["cacheRead"] += int(u.get("cacheRead") or 0)
        total["cacheWrite"] += int(u.get("cacheWrite") or 0)
        total["reasoning"] += int(u.get("reasoning") or 0)
        cost = u.get("cost")
        if isinstance(cost, dict):
            total["cost"] += float(cost.get("total") or 0.0)
    return total


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--harnesses", default="pi_thin,pi_stock")
    ap.add_argument("--model", default="deepseek-v4.1-flash", choices=list(memlib.MODELS))
    ap.add_argument("--batches", type=int, default=100)
    ap.add_argument("--thin-context", type=int, default=30000)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--results", default=str(ROOT / "results" / "compaction.jsonl"))
    ap.add_argument("--transcripts-dir", default=str(ROOT / "transcripts" / "compaction"))
    ap.add_argument("--debug-log", default="")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--keep-home", action="store_true")
    ap.add_argument("--seed", type=int, default=20261226)
    args = ap.parse_args()

    messages, planted_text = make_batch_history(args.batches, args.seed)
    total_chars = sum(len(m["content"]) for m in messages)
    print(f"generated {len(messages)} seeded messages, {total_chars:,} chars (~{total_chars/4:,.0f} tokens est)", flush=True)

    harnesses = [h.strip() for h in args.harnesses.split(",") if h.strip()]
    out_path = Path(args.results)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    transcripts_dir = Path(args.transcripts_dir)
    transcripts_dir.mkdir(parents=True, exist_ok=True)
    debug_path = Path(args.debug_log) if args.debug_log else None
    if debug_path:
        debug_path.parent.mkdir(parents=True, exist_ok=True)

    for harness in harnesses:
        run_one(harness, args, messages, out_path, transcripts_dir, debug_path)


def run_one(harness, args, messages, out_path, transcripts_dir, debug_path):
    home = None
    try:
        home, workdir, env = memlib.make_home(harness)
        sroot = memlib.seed_root(home, harness)
        sid = "9f8e7d6c-5b4a-4321-9876-0f1e2d3c4b5a"
        start = datetime(2026, 11, 1, 9, 0, tzinfo=memlib.local_tz())
        session_path = sroot / "2026-11-01T09-00-00_compaction-session.jsonl"
        memlib.write_seeded_session(session_path, sid, str(workdir.resolve()), start, messages)
        extra_args = []
        if harness == "pi_thin":
            extra_args = ["--thin-context", str(args.thin_context)]

        label = f"compaction {harness} {args.model}"
        step1_prompt = "Reply with just the word OK."
        r1 = memlib.run_pi(
            harness, step1_prompt, workdir, home, env, args.model,
            timeout_s=args.timeout, session_path=session_path, extra_args=extra_args,
            debug_path=debug_path, live=not args.quiet, label=label + " step1",
        )
        compactions = find_compactions(session_path)
        summary_text = None
        if compactions:
            summary_text = str(compactions[-1].get("summary") or "")
        # If compaction happened, inspect whether the planted partners survived
        # in the summary (a summary-only leak invalidates recall scoring).
        summary_has_partners = bool(
            summary_text
            and all(p in summary_text for p in PLANTED_PARTNERS)
        )

        step2_prompt = (
            "Earlier in this session we reviewed a series of delivery batches. "
            f"Which two files were delivered in the same batch as `{PLANTED_FILE}`? "
            "Answer with just the two filenames."
        )
        r2 = memlib.run_pi(
            harness, step2_prompt, workdir, home, env, args.model,
            timeout_s=args.timeout, session_path=session_path, extra_args=extra_args,
            debug_path=debug_path, live=not args.quiet, label=label + " step2",
        )
        accept = [r"(?=.*kestrel_ledger_4a9c\.py)(?=.*saffron_router_e2b7\.py)"]
        correct, matched = memlib.score_text(r2["final_text"], accept)
        comp_usage = sum_compaction_usage(compactions)
        total_usage = {
            k: r1["usage"].get(k, 0) + r2["usage"].get(k, 0) + comp_usage.get(k, 0)
            for k in ("input", "output", "cacheRead", "cacheWrite", "reasoning", "cost")
        }
        total_usage["assistant_messages"] = r1["usage"].get("assistant_messages", 0) + r2["usage"].get("assistant_messages", 0)
        ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
        tool_summary2 = {}
        for c in r2["tool_calls"]:
            name = c.get("name") or "?"
            tool_summary2[name] = tool_summary2.get(name, 0) + 1
        row = {
            "ts": ts,
            "benchmark": "compaction-recall",
            "task_id": "compaction-planted-batch",
            "harness": harness,
            "model": args.model,
            "thin_context": args.thin_context if harness == "pi_thin" else None,
            "completed_step1": r1["completed"],
            "completed_step2": r2["completed"],
            "error_step1": r1["error"],
            "error_step2": r2["error"],
            "step1_final_text": r1["final_text"],
            "step2_final_text": r2["final_text"],
            "correct": correct,
            "matched_pattern": matched,
            "step1_elapsed_s": r1["elapsed_s"],
            "step2_elapsed_s": r2["elapsed_s"],
            "elapsed_s": round(r1["elapsed_s"] + r2["elapsed_s"], 2),
            "compaction_count": len(compactions),
            "compaction_summary_chars": len(summary_text) if summary_text else 0,
            "compaction_summary_has_both_partners": summary_has_partners,
            "compaction_summary_preview": (summary_text or "")[:1200],
            "compaction_usage": comp_usage,
            "step1_usage": r1["usage"],
            "step2_usage": r2["usage"],
            "total_usage": total_usage,
            "step2_tool_summary": tool_summary2,
            "step2_tool_calls": r2["tool_calls"],
            "step2_log_tool_calls": r2["log_tool_calls"],
            "seed_history_chars": sum(len(m["content"]) for m in messages),
            "seed_message_count": len(messages),
            "planted_batch": PLANTED_BATCH,
            "planted_file": PLANTED_FILE,
            "planted_partners": PLANTED_PARTNERS,
        }
        transcript_path = transcripts_dir / f"compaction_{harness}_{args.model}.txt"
        header = [
            f"benchmark=compaction-recall harness={harness} model={args.model} thin_context={row['thin_context']}",
            f"seeded_messages={len(messages)} seeded_chars={row['seed_history_chars']}",
            f"step1_completed={r1['completed']} error={r1['error']} elapsed={r1['elapsed_s']}s usage={json.dumps(r1['usage'])}",
            f"compactions={len(compactions)} summary_has_partners={summary_has_partners}",
            f"compaction_summary={summary_text!r}",
            f"step2_completed={r2['completed']} error={r2['error']} elapsed={r2['elapsed_s']}s correct={correct}",
            f"step2_final_text={r2['final_text']}",
            f"step2_usage={json.dumps(r2['usage'])}",
        ]
        # Interleave both event streams with markers.
        events = [{"_step1": True}] + r1["events"] + [{"_step2": True}] + r2["events"]
        memlib.write_transcript(transcript_path, header, events)
        row["transcript_path"] = str(transcript_path)
        with open(out_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        status = "PASS" if correct else "FAIL"
        print(
            f"{status} {label} compactions={len(compactions)} "
            f"step1_elapsed={r1['elapsed_s']}s step2_elapsed={r2['elapsed_s']}s "
            f"step2_answer={r2['final_text'][:160]!r}",
            flush=True,
        )
    finally:
        if home is not None and not args.keep_home:
            shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    main()
