#!/usr/bin/env python3
"""Run the LongMemEval-oracle cross-session recall eval on pi_thin / pi_stock."""
from __future__ import annotations

import argparse
import json
import random
import shutil
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import memlib

ROOT = Path(__file__).resolve().parent
ORACLE = ROOT / "data" / "longmemeval_oracle.json"
TASKS_FILE = ROOT / "tasks_lme.json"


def load_oracle():
    return json.loads(ORACLE.read_text(encoding="utf-8"))


def pick_distractor_pool(oracle, selected_qids):
    pool = []
    for row in oracle:
        qid = row["question_id"]
        if qid in selected_qids:
            continue
        for idx, (sid, date_str, sess) in enumerate(zip(row["haystack_session_ids"], row["haystack_dates"], row["haystack_sessions"])):
            pool.append({
                "source_qid": qid,
                "source_index": idx,
                "session_id": sid,
                "date": date_str,
                "messages": sess,
                "text": "\n".join(m.get("content", "") for m in sess if isinstance(m, dict)),
            })
    return pool


def build_seed_sessions(task_row, oracle_by_id, distractor_pool, distractor_n, rng):
    row = oracle_by_id[task_row["question_id"]]
    target = []
    seen_sids = set()
    for idx, (sid, date_str, sess) in enumerate(zip(row["haystack_session_ids"], row["haystack_dates"], row["haystack_sessions"])):
        dt = memlib.parse_lme_datetime(date_str)
        anon = str(uuid.uuid5(uuid.NAMESPACE_URL, f"lme:{task_row['question_id']}:{sid}:{idx}"))
        target.append({
            "orig_session_id": sid,
            "session_id": anon,
            "date_str": date_str,
            "dt": dt,
            "messages": sess,
            "role": "target",
            "source_qid": task_row["question_id"],
        })
        seen_sids.add(anon)
    target.sort(key=lambda r: r["dt"])

    distractors = []
    if distractor_n > 0 and distractor_pool:
        # A session from the future of the question date is impossible in real
        # life and corrupts temporal reasoning; keep the haystack causal.
        question_dt = memlib.parse_lme_datetime(task_row["question_date"])
        candidates = []
        for rec in distractor_pool:
            dt = memlib.parse_lme_datetime(rec["date"])
            if dt <= question_dt:
                rec = dict(rec)
                rec["_dt"] = dt
                candidates.append(rec)
        rng.shuffle(candidates)
        for rec in candidates:
            if len(distractors) >= distractor_n:
                break
            dt = rec["_dt"]
            anon = str(uuid.uuid5(uuid.NAMESPACE_URL, f"dist:{task_row['question_id']}:{rec['source_qid']}:{rec['session_id']}:{rec['source_index']}"))
            if anon in seen_sids:
                continue
            seen_sids.add(anon)
            distractors.append({
                "orig_session_id": rec["session_id"],
                "session_id": anon,
                "date_str": rec["date"],
                "dt": dt,
                "messages": rec["messages"],
                "role": "distractor",
                "source_qid": rec["source_qid"],
            })
    distractors.sort(key=lambda r: r["dt"])
    return target, distractors


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tasks", default=str(TASKS_FILE))
    ap.add_argument("--task-ids", default="", help="comma-separated task ids")
    ap.add_argument("--harnesses", default="pi_thin,pi_stock")
    ap.add_argument("--model", default="deepseek-v4.1-flash", choices=list(memlib.MODELS))
    ap.add_argument("--trials", type=int, default=1)
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--distractors", type=int, default=0)
    ap.add_argument("--seed", type=int, default=20261226)
    ap.add_argument("--results", default=str(ROOT / "results" / "lme.jsonl"))
    ap.add_argument("--transcripts-dir", default=str(ROOT / "transcripts" / "lme"))
    ap.add_argument("--debug-log", default="")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--keep-home", action="store_true")
    ap.add_argument("--extra-arg", action="append", default=[])
    args = ap.parse_args()

    tasks_doc = json.loads(Path(args.tasks).read_text(encoding="utf-8"))
    tasks = tasks_doc["tasks"]
    if args.task_ids:
        wanted = {x.strip() for x in args.task_ids.split(",") if x.strip()}
        tasks = [t for t in tasks if t["id"] in wanted or t["question_id"] in wanted]
        if not tasks:
            raise SystemExit(f"no tasks matched {sorted(wanted)}")
    harnesses = [h.strip() for h in args.harnesses.split(",") if h.strip()]
    for h in harnesses:
        if h not in memlib.PROFILES:
            raise SystemExit(f"unknown harness {h!r}")
    if args.model not in memlib.MODELS:
        raise SystemExit(f"unknown model {args.model!r}")

    oracle = load_oracle()
    oracle_by_id = {x["question_id"]: x for x in oracle}
    selected_qids = {t["question_id"] for t in tasks}
    pool = pick_distractor_pool(oracle, selected_qids)

    out_path = Path(args.results)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    transcripts_dir = Path(args.transcripts_dir)
    transcripts_dir.mkdir(parents=True, exist_ok=True)
    debug_path = Path(args.debug_log) if args.debug_log else None
    if debug_path:
        debug_path.parent.mkdir(parents=True, exist_ok=True)

    for task in tasks:
        for harness in harnesses:
            for trial in range(1, args.trials + 1):
                run_one(task, harness, args, oracle_by_id, pool, out_path, transcripts_dir, debug_path, trial)


def run_one(task, harness, args, oracle_by_id, pool, out_path, transcripts_dir, debug_path, trial):
    rng = random.Random(args.seed + sum(ord(c) for c in task["id"]))
    target, distractors = build_seed_sessions(task, oracle_by_id, pool, args.distractors, rng)
    home = None
    try:
        home, workdir, env = memlib.make_home(harness)
        sroot = memlib.seed_root(home, harness)
        session_records = target + distractors
        mapping = []
        for i, rec in enumerate(session_records):
            fname = f"{rec['dt'].strftime('%Y-%m-%dT%H-%M-%S')}_{memlib.safe_name(rec['session_id'])}.jsonl"
            path = sroot / fname
            memlib.write_seeded_session(path, rec["session_id"], str(workdir.resolve()), rec["dt"], rec["messages"])
            mapping.append({
                "role": rec["role"],
                "seeded_id": rec["session_id"],
                "orig_id": rec["orig_session_id"],
                "source_qid": rec["source_qid"],
                "date": rec["date_str"],
                "messages": len(rec["messages"]),
                "file": str(path),
            })
        question_dt = memlib.parse_lme_datetime(task["question_date"])
        prompt = (
            f"The current date in this scenario is {memlib.format_lme_date(task['question_date'])}. "
            "Earlier conversations with this user are stored in the local Pi session history "
            "(JSONL session logs under the agent directory's sessions folder); use the history if needed.\n\n"
            f"{task['question']}\n\n"
            "Answer concisely."
        )
        label = f"{task['id']} {harness} {args.model} t{trial}"
        extra_args = list(args.extra_arg)
        result = memlib.run_pi(
            harness, prompt, workdir, home, env, args.model,
            timeout_s=args.timeout, debug_path=debug_path,
            live=not args.quiet, label=label, extra_args=extra_args,
            fake_now=question_dt,
        )
        correct, matched = memlib.score_text(result["final_text"], task["accept"], task.get("reject", []))
        ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
        tool_summary = {}
        for c in result["tool_calls"]:
            name = c.get("name") or "?"
            tool_summary[name] = tool_summary.get(name, 0) + 1
        row = {
            "ts": ts,
            "benchmark": task.get("benchmark", "longmemeval-oracle"),
            "task_id": task["id"],
            "question_id": task["question_id"],
            "question_type": task["question_type"],
            "question": task["question"],
            "question_date": task["question_date"],
            "expected_answer": task["expected_answer"],
            "accept": task["accept"],
            "harness": harness,
            "model": args.model,
            "trial": trial,
            "distractors": len(distractors),
            "completed": result["completed"],
            "error": result["error"],
            "timed_out": result["timed_out"],
            "returncode": result["returncode"],
            "elapsed_s": result["elapsed_s"],
            "correct": correct,
            "matched_pattern": matched,
            "final_text": result["final_text"],
            "tool_calls": result["tool_calls"],
            "tool_summary": tool_summary,
            "log_tool_calls": result["log_tool_calls"],
            "usage": result["usage"],
            "cmd": result["cmd"],
            "seed_session_map": mapping,
            "notices": result["notices"],
        }
        transcript_path = transcripts_dir / f"{task['id']}_{harness}_{args.model}_t{trial}.txt"
        header = [
            f"task={task['id']} harness={harness} model={args.model} trial={trial}",
            f"question_type={task['question_type']} distractors={len(distractors)}",
            f"question={task['question']}",
            f"expected={task['expected_answer']!r} accept={task['accept']}",
            f"correct={correct} matched={matched} elapsed={result['elapsed_s']}s",
            f"final_text={result['final_text']}",
            f"usage={json.dumps(result['usage'], ensure_ascii=False)}",
            f"seed_map={json.dumps(mapping, ensure_ascii=False)}",
        ]
        memlib.write_transcript(transcript_path, header, result["events"], extra={"stderr_tail": result["stderr"][-2000:]})
        row["transcript_path"] = str(transcript_path)
        with open(out_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        status = "PASS" if correct else "FAIL"
        print(f"{status} {label} elapsed={result['elapsed_s']}s answer={result['final_text'][:160]!r}", flush=True)
    finally:
        if home is not None and not args.keep_home:
            shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    main()
