#!/usr/bin/env python3
"""Summarize memory-eval JSONL results (last row per key wins)."""
from __future__ import annotations
import argparse, json, sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def load_dedup(paths):
    rows = {}
    for p in paths:
        path = Path(p)
        if not path.exists():
            print(f"warning: missing {path}", file=sys.stderr)
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if r.get("benchmark") == "compaction-recall":
                key = (r.get("benchmark"), r.get("task_id"), r.get("harness"), r.get("model"))
            else:
                key = (r.get("benchmark"), r.get("task_id"), r.get("harness"), r.get("model"), r.get("trial", 1))
            rows[key] = r
    return list(rows.values())


def print_lme(rows):
    if not rows:
        return
    print("\n=== LongMemEval-oracle cross-session recall ===")
    print(f"{'model':<22}{'harness':<9}{'ok':>3}{'time_s':>9}{'input':>9}{'cacheRd':>10}{'output':>8}{'cost$':>9}  tools")
    agg = defaultdict(lambda: {"n": 0, "ok": 0, "elapsed": 0.0, "input": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "reasoning": 0, "cost": 0.0, "tools": defaultdict(int)})
    for r in sorted(rows, key=lambda r: (r["model"], r["harness"], r["task_id"])):
        u = r.get("usage") or {}
        a = agg[(r["model"], r["harness"])]
        a["n"] += 1; a["ok"] += int(bool(r.get("correct")))
        a["elapsed"] += float(r.get("elapsed_s") or 0)
        for k in ("input", "cacheRead", "cacheWrite", "output", "reasoning"):
            a[k] += int(u.get(k) or 0)
        a["cost"] += float(u.get("cost") or 0)
        for name, count in (r.get("tool_summary") or {}).items():
            a["tools"][name] += int(count)
    for (model, harness), a in sorted(agg.items()):
        tools = ", ".join(f"{k}={v}" for k, v in sorted(a["tools"].items()))
        print(f"{model:<22}{harness:<9}{a['ok']:>3}/{a['n']:<2}{a['elapsed']:>9.1f}{a['input']:>9}{a['cacheRead']:>10}{a['output']:>8}{a['cost']:>9.4f}  {tools}")
    print("\nPer task:")
    print(f"{'model':<22}{'harness':<9}{'task_id':<24}{'type':<24}{'ok':>3}{'time_s':>8}{'input':>8}{'cacheRd':>9}{'out':>6}{'cost$':>8}  tools")
    for r in sorted(rows, key=lambda r: (r["model"], r["harness"], r["task_id"])):
        u = r.get("usage") or {}
        tools = ", ".join(f"{k}={v}" for k, v in sorted((r.get("tool_summary") or {}).items()))
        print(f"{r['model']:<22}{r['harness']:<9}{r['task_id']:<24}{r.get('question_type',''):<24}{('Y' if r.get('correct') else 'n'):>3}{float(r.get('elapsed_s') or 0):>8.1f}{int(u.get('input') or 0):>8}{int(u.get('cacheRead') or 0):>9}{int(u.get('output') or 0):>6}{float(u.get('cost') or 0):>8.4f}  {tools}")
    print("\nAnswers:")
    for r in sorted(rows, key=lambda r: (r["model"], r["harness"], r["task_id"])):
        print(f"- {r['model']} {r['harness']} {r['task_id']} [{'PASS' if r['correct'] else 'FAIL'}]: {r.get('final_text','')[:240]!r}")


def print_compaction(rows):
    if not rows:
        return
    print("\n=== Forced-compaction recall ===")
    print(f"{'model':<22}{'harness':<9}{'ok':>3}{'comp':>5}{'t1_s':>7}{'t2_s':>7}{'step1_in':>9}{'step2_in':>9}{'comp_in':>8}{'cacheRd':>9}{'out':>6}{'cost$':>9}  step2_tools")
    for r in sorted(rows, key=lambda r: (r["model"], r["harness"])):
        u1 = r.get("step1_usage") or {}; u2 = r.get("step2_usage") or {}; uc = r.get("compaction_usage") or {}
        tot = r.get("total_usage") or {}
        tools = ", ".join(f"{k}={v}" for k, v in sorted((r.get("step2_tool_summary") or {}).items()))
        tool_col = f"  {tools}" if tools else ""
        print(f"{r['model']:<22}{r['harness']:<9}{('Y' if r.get('correct') else 'n'):>3}{r.get('compaction_count',0):>5}{float(r.get('step1_elapsed_s') or 0):>7.1f}{float(r.get('step2_elapsed_s') or 0):>7.1f}{int(u1.get('input') or 0):>9}{int(u2.get('input') or 0):>9}{int(uc.get('input') or 0):>8}{int(tot.get('cacheRead') or 0):>9}{int(tot.get('output') or 0):>6}{float(tot.get('cost') or 0):>9.4f}{tool_col}")
        print(f"    summary_has_both_partners={r.get('compaction_summary_has_both_partners')} answer={r.get('step2_final_text','')[:160]!r}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("result_files", nargs="*")
    ap.add_argument("--lme", nargs="*", default=None)
    ap.add_argument("--compaction", nargs="*", default=None)
    args = ap.parse_args()
    lme_files = args.lme if args.lme is not None else [str(ROOT / "results" / "lme-glm-t1.jsonl"), str(ROOT / "results" / "lme-deepseek-t1.jsonl")]
    comp_files = args.compaction if args.compaction is not None else [str(ROOT / "results" / "compaction-glm-t1.jsonl"), str(ROOT / "results" / "compaction-deepseek-t1.jsonl")]
    if args.result_files:
        rows = load_dedup(args.result_files)
        print_lme([r for r in rows if r.get("benchmark") != "compaction-recall"])
        print_compaction([r for r in rows if r.get("benchmark") == "compaction-recall"])
        return
    rows = load_dedup(lme_files + comp_files)
    print_lme([r for r in rows if r.get("benchmark") != "compaction-recall"])
    print_compaction([r for r in rows if r.get("benchmark") == "compaction-recall"])


if __name__ == "__main__":
    main()
