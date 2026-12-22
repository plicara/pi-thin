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
  scripts/rpc-smoke.mjs  quick check that the extension loads in Pi
  docs/                  usage, design and development docs
  package.json           pi package manifest (pi.extensions)
```

There is no build step. `src/` loads Pi only when it needs to summarize, so plain Node can run the unit tests.

## Tests

```bash
npm test         # unit tests
npm run smoke    # end-to-end tests against real Pi
```

`npm run smoke` needs `pi` on your `PATH`. It uses a scripted local model and temporary home folders, so it costs nothing and leaves your own setup alone. Its parts can be run separately:

| Command | What it covers |
| --- | --- |
| `node scripts/rpc-smoke.mjs` | The extension loads in Pi and `/thin` switches tools |
| `node scripts/e2e.mjs` | The extension running in the installed `pi` |
| `node scripts/e2e.mjs --command` | The `pi-thin` command, packed and freshly installed |
| `node scripts/e2e.mjs cap gate` | Only the scenarios whose names contain these words |

## Upgrading Pi

The version is pinned in `peerDependencies`, because many Pi releases contain breaking changes. A global npm install brings that version along, while `pi install` skips it and uses the Pi that is running. To upgrade, raise the pin, run both test commands, and check the APIs listed in [Pi APIs](pi-api.md).
