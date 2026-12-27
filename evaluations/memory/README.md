# pi-thin memory & compaction evaluation

Two small, self-contained evals targeting pi-thin's distinctive features:
`log_search` / `log_read` cross-session recall, and recovery after pi-thin's
context cap compacts older history.

## Layout

- `fetch_data.py` — downloads the LongMemEval oracle set into `data/` (15 MB, 500 questions; not committed).
- `build_lme_tasks.py` — builds `tasks_lme.json`: a curated 12-question subset
  (3 temporal, 3 multi-session, 4 knowledge-update, 1 single-session-user,
  1 single-session-assistant) with deterministic answer patterns checked against
  the gold answers.
- `memlib.py` — isolated-HOME runner, Pi JSONL seeding, sandbox wrapper, Node
  fake-clock preload, event parser, scoring.
- `run_memory_eval.py` — cross-session recall runner. Seeds each task's target
  sessions plus 15 distractor sessions from other LongMemEval questions, all
  dated on or before the question date, with anonymised UUID session IDs, and
  runs `pi_thin` / `pi_stock` headless.
- `run_compaction_eval.py` — seeds a long current session (100 delivery
  batches, ~41k tokens), resumes it for an "OK" turn to trigger `--thin-context
  30000` compaction, then resumes it again and asks for a detail planted only
  in batch 007. Checks that the compaction summary does not contain the answer.
- `run_long_eval.py` — seeds one ~460k-token session, then asks eight questions
  in a row. Compares stock Pi with pi-thin at its default 400k limit and at
  1M (`--limits stock,400k,1000k`).
- `summarize_memory.py` — per-task and per-harness tables; dedupes last row per key.
- `results/lme-{glm,deepseek}-t1.jsonl` — 24 rows each (12 tasks × 2 harnesses).
- `results/compaction-{glm,deepseek}-t1.jsonl` — 2 rows each.
- `results/long-{glm,deepseek}.jsonl` — 9 rows each (3 limits × 3 trials).
- `results/summary.txt` — generated summary of the recall and forced-compaction runs.
- Local smoke runs, logs, and transcripts are gitignored and not committed; the official results above are included.

## Reproduce

```bash
cd evaluations/memory
python3 fetch_data.py
python3 build_lme_tasks.py

python3 run_memory_eval.py \
  --harnesses pi_thin,pi_stock --model glm-5.3-flash \
  --distractors 15 --timeout 240 \
  --results results/lme-glm-t1.jsonl \
  --transcripts-dir transcripts/lme-glm-t1 \
  --debug-log logs/lme-glm-t1.log

python3 run_compaction_eval.py \
  --harnesses pi_thin,pi_stock --model glm-5.3-flash \
  --batches 100 --thin-context 30000 --timeout 240 \
  --results results/compaction-glm-t1.jsonl \
  --transcripts-dir transcripts/compaction-glm-t1 \
  --debug-log logs/compaction-glm-t1.log

python3 summarize_memory.py

python3 run_long_eval.py --model glm-5.3-flash --trials 3 \
  --results results/long-glm.jsonl
```

## Trust / smoke findings that changed the implementation

Live smoke testing caught several things code review alone would not:

1. **Answer leak via Spotlight.** With no filesystem isolation, a `pi_stock`
   smoke run ran `mdfind` and found this repo's `tasks_lme.json`, then read the
   expected answer. The child process is now wrapped in
   `sandbox-exec` denying read/write to `/Users/adrian`; both harnesses remain
   able to read their own isolated HOME and seeded sessions. (Network is still
   allowed; no web-based leakage was observed.)
2. **DST timezone bug.** Parsing LongMemEval's local dates with a fixed current
   UTC offset shifted summer sessions by +1 hour (Europe/Rome). `local_tz()`
   now uses `ZoneInfo` resolved from `/etc/localtime`.
3. **Seeded-session resume crash.** Resuming a seeded Pi session failed with
   `Cannot read properties of undefined (reading 'totalTokens')` because
   assistant entries lacked `usage`. Seeded assistant entries now include Pi's
   required fields; the two-step compaction flow works live.
4. **Future distractors.** Initially, distractor sessions from other questions
   could be dated after the task's question date, corrupting temporal reasoning.
   Distractors are now filtered to `date <= question_date`.
5. **`scope="cwd"` mismatch.** `/var/folders/...` vs `/private/var/folders/...`
   made seeded session headers not match Pi's resolved cwd, so `scope="cwd"`
   returned no matches. Headers now use `workdir.resolve()`.
6. **Clock contradiction.** `log_search` reported `Now: 2026-12-26` while the
   prompt said the scenario date was in 2023. A small Node preload in the
   sandboxed HOME pins `Date` to the question date for pi-thin/Pi; verified
   `Now: Mon 2023-04-10 23:07` in live tool output. (Bash `date` still sees real
   time; the prompt states the scenario date explicitly.)
7. **Stock Pi is not memoryless.** Stock Pi can grep/parse seeded JSONL session
   logs with bash. A shared prompt line about local Pi session history gives it
   a consistent chance to find them. The comparison therefore measures tooling
   and efficiency, not a unique capability.
8. **Ambiguous LongMemEval items were removed.** Smoke runs showed:
   `0a995998` (gold 3 vs plausible count 2), `6d550036` (ambiguous "led"),
   `6a1eabeb` (gold 25:50 vs explicit "set a personal best ... 27:12"), and
   `852ce960` (gold $400k vs explicit $350k; also exposed a too-lax substring
   scorer that matched pi-thin's mention of $400k inside its $350k answer).
   Final 12 tasks have clear answers; all final PASS/FAIL texts were inspected.
9. **Compaction summary leak check.** Initial planted partners
   (`kestrel_ledger.py`, `saffron_router.py`) lacked the random hex suffix used
   by every other file, and GLM's summary quoted them as naming examples. They
   were renamed to `kestrel_ledger_4a9c.py` / `saffron_router_e2b7.py`; all four
   final compaction runs report `compaction_summary_has_both_partners: false`.

## Results

### Cross-session recall (12 tasks, 15 distractors, 1 trial, thinking max)

| model | harness | solved | wall s | input | cacheRead | output | est. cost |
|---|---|---:|---:|---:|---:|---:|---:|
| DeepSeek V4.1 Flash | pi_stock | 11/12 | 269.5 | 262,299 | 607,488 | 18,642 | $0.0524 |
| DeepSeek V4.1 Flash | pi_thin | 12/12 | 199.2 | 221,487 | 473,600 | 17,772 | $0.0453 |
| GLM-5.3-Flash | pi_stock | 12/12 | 189.2 | 139,014 | 228,480 | 11,895 | $0.0337 |
| GLM-5.3-Flash | pi_thin | 11/12 | 131.2 | 101,479 | 303,520 | 7,589 | $0.0281 |

- Accuracy tied at 23/24 overall (95.8% each). pi_thin was faster and lower
  fresh-input/output/cost on both models (wall time −26% to −31%, input −16% to
  −27%, cost −13.5% to −16.6%).
- GLM `pi_thin` missed `lme-945e3d21` ("how often yoga"): searching
  `yoga anxiety` matched only the older session's "twice a week"; the newer
  session says "three times a week" without saying "anxiety", so FTS AND
  returned no newer hit. Stock read both and answered three times.
- DeepSeek `pi_stock` missed `lme-830ce83f` (Rachel's move): answered the older
  Chicago session instead of the newer "suburbs" update. pi_thin got it.
- Tool use: pi_thin used 42–55 `log_search`, 23–38 `log_read`, plus a few
  bash/list calls; stock used 62–68 bash scripts (and one read).

### Forced-compaction recall (100 batches ≈ 41k-token history, `--thin-context 30000`)

| model | harness | correct | compactions | step1 s | step2 s | step1 input | step2 input | compaction input | cacheRead | output | est. cost | step2 tools |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| DeepSeek | pi_stock | Y | 0 | 2.5 | 2.0 | 40,652 | 254 | 0 | 41,472 | 101 | $0.0063 | — |
| DeepSeek | pi_thin | Y | 1 | 23.5 | 6.4 | 40,725 | 21,804 | 20,137 | 45,056 | 3,052 | $0.0144 | log_search=1, log_read=1 |
| GLM | pi_stock | Y | 0 | 2.3 | 2.1 | 40,838 | 576 | 0 | 40,320 | 142 | $0.0075 | — |
| GLM | pi_thin | Y | 1 | 32.0 | 19.6 | 40,667 | 24,287 | 20,105 | 42,560 | 3,850 | $0.0160 | log_search=1, log_read=1 |

- pi_thin compacts once, the summary drops batch 007's file names, and the
  model recovers them via `log_search(scope="session")` + `log_read`.
- Stock answers from full context without compaction. Here pi_thin pays ~20k
  extra input tokens for the compaction summary and is slower; the forced 30k
  cap is what makes it compact. At the default 400k cap this small session would
  not trigger compaction.

- So this test shows that dropped details can be recovered, not what the 400k
  default costs or saves. See the next section for that.

### Long session at the real limit (1,150 batches ≈ 460k tokens, 8 questions, 3 trials)

| model | limit | correct | compactions | first turn s | s / question | est. cost / session |
|---|---|---:|---:|---:|---:|---:|
| DeepSeek | stock | 24/24 | 0 | 9.7 | 3.9 | $0.081 |
| DeepSeek | 400k | 24/24 | 1 | 26.0 | 3.9 | $0.143 |
| DeepSeek | 1000k | 24/24 | 0 | 5.8 | 4.8 | $0.082 |
| GLM | stock | 24/24 | 0 | 17.6 | 3.2 | $0.189 |
| GLM | 400k | 24/24 | 1 | 53.5 | 3.8 | $0.151 |
| GLM | 1000k | 24/24 | 0 | 22.9 | 4.3 | $0.189 |

- Compacting at 400k lost no answers. The summary kept the plain facts, and the
  model recovered exact file names with `log_search` + `log_read`.
- The compaction costs about $0.07 once and leaves a ~22k-token context. At
  catalog prices it pays off after about 5 more questions on GLM and about 85 on
  DeepSeek, whose cached input is far cheaper.
- The filler is repetitive, so the planted facts stand out to the summarizer. A
  real session is a harder test. Nothing here goes past 1M tokens, where stock Pi
  has to compact too.
- These runs used the `log_search` change in #7, on Linux, with a mount namespace
  standing in for `sandbox-exec`.

## Scoring notes

- A repeat run (3 trials) turned up two gaps in the patterns, now fixed: "3½ weeks"
  was marked wrong, and two wrong headline answers passed because they also
  mentioned the right one (`reject` in `tasks_lme.json`). The committed recall
  results score the same as before.
- Runs use temporary folders named `memeval_*`. In that repeat run DeepSeek twice
  guessed from the name that it was being tested and searched the disk for the
  question. Keep the sandbox on.

## Caveats

- Single trial per cell; 12 curated oracle questions is a smoke/pilot, not the
  full 500-question LongMemEval.
- Deterministic regex scoring for hand-cleared answers (not LongMemEval's
  official LLM judge); inspect `results/summary.txt` for every final answer.
- Cost is local catalog estimate, not provider billing (opencode-go subscription).
- The isolated runner uses macOS `sandbox-exec` to block `/Users/adrian` reads/writes during model runs; it does not block network. Python 3.11+ is required.
- Raw transcripts/logs are local-only because they contain full model turns and tool output.
