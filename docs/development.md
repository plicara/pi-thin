# Development

[← README](../README.md)

## Code layout

```
pi-thin/
  bin/pi-thin.mjs        standalone command: own folder, pinned Pi, thin by default
  src/index.ts           Pi extension entry: flags/commands, hooks, 4 tools
  src/session-index.ts   SQLite FTS5 index over Pi JSONL sessions
  src/safety.ts          command/path rules for the gate
  src/shell-words.ts     shell splitter: commands vs. quoted/heredoc data
  src/thin-mode.ts       thin prompt, prompt-options transform, state lookup
  src/context-meter.ts   usage totals + formatting
  src/context-cap.ts     400k context limit for thin mode
  src/dates.ts           local dates with weekday and age
  tests/                 node:test unit + mock-ExtensionAPI integration tests
  scripts/e2e.mjs        end-to-end suite: real Pi, scripted model
  scripts/rpc-smoke.mjs  live Pi RPC smoke (no model call)
  docs/                  usage, design and development notes
  RESEARCH.md            verified API/source notes
  package.json           pi package manifest (pi.extensions)
```

There is no build step. `src/` loads Pi only when it needs to summarize, so plain Node can run the unit tests.

## Tests

None of these cost anything or call a real model.

| Command | What it checks | Result on 2026-12-21 |
| --- | --- | --- |
| `npm test` | Each module, plus the extension against a mock Pi | 36/36 |
| `node scripts/rpc-smoke.mjs` | The extension loads in real Pi and `/thin` switches tools | Pass |
| `node scripts/e2e.mjs` | The extension in the installed `pi`, with a scripted model | 21/21 |
| `node scripts/e2e.mjs --command` | The `pi-thin` command, packed and installed fresh | 25/25 |

`npm run smoke` runs the last three. To run only some end-to-end scenarios, add words from their names: `node scripts/e2e.mjs cap gate`.

The end-to-end suite checks what Pi really sends to the model: toggling, restarts, new and forked sessions, search, confirmations, and the context limit. It also covers a damaged index, four Pi processes sharing one index, and that the command changes nothing in the normal Pi folder.

## Trials with real data and models

These were one-off runs with Pi 1.10.0 and Node 26.15.1. The models worked on made-up session logs.

- **Gate against 509 real bash calls from local Pi logs**: 24 flagged, all forced or recursive `rm`. The first version flagged 50, including 29 "protected path" hits where nothing protected was written.
- **Real model (DeepSeek V4.1 Flash 1214), made-up session logs**: a small bug fix, a question answered only by older sessions, and gated commands, with and without other packages installed. `ctx.ui.confirm` was checked in the TUI both ways: yes ran the command, no blocked it.
- **Recovery after compaction, real model** (limit forced to 30k, lookalike data in other sessions): before hits were marked, 3 of 4 runs found the right value and one answered from another session. With marking and `scope: "session"`, all 3 runs that compacted were right.
- **Context cap, real model** (`--thin-context 30k`): 3 of 3 runs compacted twice mid-task, carried on, and recovered a dropped detail from the log. With thin mode off the same session was not compacted.
- **The 400k default, real model**: one session printed 24 files of random data, was compacted at about 409k in 6 s, finished the job, still knew a fact from its first message, and recovered an exact value from the third file through the log. Pi estimates new tool output at 4 characters per token, so dense data can overshoot the cap by some tens of thousands of tokens.
- **Memory and coding together, real model**: a policy agreed in one old session and replaced in a later one had to be found and implemented. 4 of 4 runs used the newer one and gave its date. One of them ran in the TUI, followed by resume, both gate answers, a compaction, Escape, `/thin off` and `/new`. The installed `pi-thin` command did the same task correctly in the TUI.

They are small runs that show the pieces work. Whether thin mode does better than default Pi still needs a side-by-side comparison.

## Upgrading Pi

The version is pinned in `peerDependencies`, because many Pi releases contain breaking changes. A global npm install brings that version along, while `pi install` skips it and uses the Pi that is running. To upgrade, raise the pin and run `npm test` and `npm run smoke`.
