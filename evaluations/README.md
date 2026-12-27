# Evaluations

Exploratory evaluations of pi-thin against stock Pi. Both studies are small pilots, single-trial except for the long-session test, with local cost estimates from the OpenCode Go model catalog, not provider billing or audited benchmark scores.

## Studies

- [`openbench/`](openbench/) — eight OpenBench coding tasks comparing `pi_thin` and `pi_stock` on GLM-5.3-Flash and DeepSeek V4.1 Flash.
- [`memory/`](memory/) — twelve LongMemEval-oracle cross-session recall questions plus a forced-compaction recovery test and a 460k-token long-session test.

## Headline results

### OpenBench coding tasks (8 tasks, 1 trial, max thinking)

| Model | Harness | Clean | Tokens (fresh) | Wall s | Est. cost |
|---|---|---:|---:|---:|---:|
| DeepSeek V4.1 Flash | pi_stock | 8/8 | 224,056 | 466.0 | $0.0678 |
| DeepSeek V4.1 Flash | pi_thin | 8/8 | 174,830 | 505.0 | $0.0588 |
| GLM-5.3-Flash | pi_stock | 7/8 | 161,570 | 1,229.9 | $0.0571 |
| GLM-5.3-Flash | pi_thin | 8/8 | 390,196 | 2,065.9 | $0.2160 |

### Memory and compaction (12 recall tasks + 1 forced-compaction task)

| Model | Harness | Recall solved | Recall wall s | Recall est. cost | Compaction recall |
|---|---|---:|---:|---:|---|
| DeepSeek V4.1 Flash | pi_stock | 11/12 | 269.5 | $0.0524 | pass (no compaction) |
| DeepSeek V4.1 Flash | pi_thin | 12/12 | 199.2 | $0.0453 | pass (1 compaction) |
| GLM-5.3-Flash | pi_stock | 12/12 | 189.2 | $0.0337 | pass (no compaction) |
| GLM-5.3-Flash | pi_thin | 11/12 | 131.2 | $0.0281 | pass (1 compaction) |

Cross-session recall tied at 23/24 overall; pi-thin was faster and lower-cost on both models. On the forced-compaction task both harnesses answered correctly, with pi-thin recovering the dropped detail via `log_search(scope="session")` + `log_read`. That task forces a 30k limit on a 41k-token session, so it does not reflect the 400k default.

At the default, on a 460k-token session with eight questions (3 trials per setup), stock Pi and pi-thin at 400k and at 1M all answered 48/48. Compacting adds one pause and about $0.07, which GLM earns back within a few questions and DeepSeek only over a long session.

See each study's README for methodology, commands, caveats, and the smoke-test findings that shaped the harnesses. Raw transcripts, logs, and the downloaded LongMemEval dataset are local-only and gitignored.
