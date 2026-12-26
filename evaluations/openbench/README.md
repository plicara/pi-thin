# OpenBench coding-agent eval

Pilot comparison of `pi_thin` (standalone `pi-thin`) and `pi_stock` (`pi` with the same Pi version) on the eight historical core tasks of [OpenBench](https://github.com/minghinmatthewlam/openbench), using `obench legacy run` without Docker.

## Files

- `adapters/pi_eval_common.py` — shared isolated-HOME runner; copies only `auth.json` from the real agent directory, runs `--no-approve --no-session --mode json`, and parses `turn_end` usage.
- `adapters/pi_stock.py`, `adapters/pi_thin.py` — OpenBench adapter entry points for the two profiles.
- `scripts/summarize.py` — per-task table and harness totals; deduplicates by `(harness, model, task, trial)`, keeping the last row.
- `results/glm-t1.jsonl` — GLM-5.3-Flash, one trial, 8 tasks × 2 harnesses (16 rows).
- `results/glm-webcore-stock-2400.jsonl` — later 2400 s rerun of stock Pi's timed-out webcore row.
- `results/deepseek-t1.jsonl` — DeepSeek V4.1 Flash, one trial, 8 tasks × 2 harnesses (16 rows).
- `results/summary.txt` — generated summary of the deduplicated results.

## Results (deduplicated; last row per key wins)

| Model | Harness | Clean | Fresh tokens | Wall s | Est. cost |
|---|---|---:|---:|---:|---:|
| DeepSeek V4.1 Flash | pi_stock | 8/8 | 224,056 | 466.0 | $0.0678 |
| DeepSeek V4.1 Flash | pi_thin | 8/8 | 174,830 | 505.0 | $0.0588 |
| GLM-5.3-Flash | pi_stock | 7/8 | 161,570 | 1,229.9 | $0.0571 |
| GLM-5.3-Flash | pi_thin | 8/8 | 390,196 | 2,065.9 | $0.2160 |

`results/summary.txt` has every task's checker result, tokens, wall time, and cost. Costs come from `usage_raw` catalog estimates (`totalFromProvider: false`), not provider invoices.

Notes:

- On GLM-5.3-Flash the stock Pi webcore attempt first hit the 1200 s timeout with a passing checker, then a 2400 s rerun completed but failed with score 0.3 (`wrong_answer`); the deduplicated result records the failure. Webcore is noisy on GLM.
- On DeepSeek V4.1 Flash pi-thin used 22% fewer fresh tokens and 13% lower estimated cost while taking 8% longer wall time; it was much lighter on webcore and add-feature, and heavier on taskflow.
- On GLM-5.3-Flash pi-thin was much heavier on add-feature and webcore; stock Pi failed webcore after the rerun while pi-thin passed 8/8.

## Reproducing

These adapters target `opencode-go` and were run with the OpenBench legacy runner. They are not upstream OpenBench adapters.

```bash
git clone https://github.com/minghinmatthewlam/openbench.git
cd openbench
uv venv --python 3.14 .venv
uv pip install -e .
# OpenBench's doctor discovers known harnesses in obench/adapters.
ln -s "$PWD/../evaluations/openbench/adapters/pi_eval_common.py" obench/adapters/
ln -s "$PWD/../evaluations/openbench/adapters/pi_stock.py" obench/adapters/
ln -s "$PWD/../evaluations/openbench/adapters/pi_thin.py" obench/adapters/

PI_EVAL_DEBUG_LOG=logs/live.jsonl .venv/bin/python -u -m obench.cli legacy run \
  --tasks-dir tasks --harness pi_stock,pi_thin --task add-feature,build-a-cli,fix-failing-test,make-ci-green,make-it-run,misleading-error,taskflow,webcore \
  --model deepseek-v4.1-flash --trials 1 --timeout 2400 --checker-timeout 180 \
  --results-path results/deepseek-t1.jsonl --transcripts-dir transcripts/deepseek-t1

python3 ../evaluations/openbench/scripts/summarize.py \
  results/glm-t1.jsonl results/glm-webcore-stock-2400.jsonl results/deepseek-t1.jsonl
```

The `--task` flag takes a comma-separated list. The exact clone path above is illustrative; point the symlinks at this directory's `adapters/`.

## Caveats

- Single trial per cell and eight tasks; variance is not measured.
- `obench legacy run` uses the cloned repository's `tasks/` directory; OpenBench's newer Harbor tasks are not covered here.
- Adapters were kept local because upstream OpenBench's stock `pi` adapter targets subscription routes rather than `opencode-go`.
- Local cost estimates are catalog prices; OpenCode Go is a subscription.
