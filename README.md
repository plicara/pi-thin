# pi-thin

A thin, memory-literate Pi extension built from the research in [../simple-harness-compendium.md](../simple-harness-compendium.md) and [../pi-thin-harness.md](../pi-thin-harness.md).

**v0.1.0 — built and verified against Pi 1.10.0 / Node 26.15.1 (2026-12-20).**

## What it does

Opt-in **thin mode** for a Pi session:

| Piece | Thin mode behavior |
| --- | --- |
| Prompt | ~135-word descriptive prompt (including the model's tool list): minimal loop, bash, raw-log memory tools, context meter, "reply without a tool when done". No Pi docs, rules, workflow, custom sections, or skill descriptions. |
| Tools | `bash` only, plus `log_search`, `log_read`, `log_list`, `context_status`. Built-in `read`/`edit`/`write` and other packages' tools are deactivated while thin mode is on. |
| Skills | Skill descriptions are hidden from the prompt (`skills = []`), but skill loading/expansion and `/skill:<name>` commands keep working. |
| Project context | `AGENTS.md`/project context, model, and cwd sections are preserved. |
| Memory | Read-only search over **all** raw Pi session JSONL files (SQLite FTS5). No write-time extraction, no auto-summaries, no memory daemon. Raw session files are never modified. |
| Meter | `context_status` reports context tokens/window/percent, cumulative input/output/cache/cost, assistant message count, elapsed, model, session id, and cwd. A compact `thin NN%` status is shown in the UI after turns. |
| Authority gate | In thin mode, destructive bash commands and writes to protected paths require `ctx.ui.confirm()`; without a UI they are blocked. Advisory pattern matching — **not a sandbox**. |
| Persistence | Thin on/off state and the prior tool list are stored as a `pi-thin-mode` custom session entry; `/resume`/reload restores thin mode (or off). `--thin` starts thin in a new session. |

## Install / try

No global install was performed. Try it for one invocation:

```bash
# clean-ish run using only this extension (explicit -e still loads with -ne)
pi -ne -e /Users/adrian/Documents/research/bitter-lesson-agents/pi-thin/src/index.ts

# start with thin mode already on for this run
pi -ne -e ./path/to/pi-thin/src/index.ts --thin
```

Or from within the `pi-thin` folder:

```bash
pi -ne -e ./src/index.ts
```

To install as a local Pi package later (not done here): `pi install /Users/adrian/Documents/research/bitter-lesson-agents/pi-thin` — `package.json` declares `pi.extensions: ["./src/index.ts"]`. Installing changes personal Pi settings; review the code first.

## Usage

```
/thin            toggle thin mode
/thin on         enable (saves current active tools, switches to bash + log_* + context_status)
/thin off        disable and restore the saved tools
/thin status     show on/off, active tools, thin tools, saved tools, prompt length note
```

`--thin` enables thin mode at session start (after session start restores any persisted state; an explicit flag wins when off).

Once thin:

- `log_search(query, limit?, scope?, role?)` — FTS5 over all indexed session events. Default `scope: "all"`; `scope: "cwd"` restricts to sessions whose header cwd equals the current cwd. Roles: `user`, `assistant`, `tool`, `summary`, `custom`. Returns ranked snippets, session name/id/cwd/time, entry id, and a ready-to-call `log_read(...)` hint.
- `log_read(session, entryId, before?, after?)` — reads the full raw entry and up to 5 neighbours each way from the session JSONL. `session` may be an id or unique prefix of at least 4 characters. Output per entry is capped at 40k chars; raw files are untouched. If a line is huge, the tool says so rather than pretending it's complete.
- `log_list(limit?)` — recent indexed sessions (newest first) with name, cwd, start time, event count.
- `context_status()` — the model-visible meter. There is deliberately no always-on injected meter line in v0 (avoids per-turn prompt/cache churn); the model calls this when it matters, and the UI status shows `thin NN%` after turns.

All session paths come from the current agent dir's `sessions/`, `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting if set, and the directory of the current session file. The index lives at `<agent dir>/thin/index.sqlite` (dir mode 0700, file 0600 where supported); delete it to rebuild from scratch. Index size is disposable; raw JSONL is source of truth.

### Memory index details

- Indexes every regular `*.jsonl` under session roots; skips symlinks.
- Extracts: user text; assistant text + `[tool call] name: args`; tool results (`[tool result: name]`); bashExecution (`$ command` + output); compaction/branch summaries; custom messages. Skips system prompt entries and thinking blocks.
- Indexes raw entries from all branches in each file, including pre-compaction originals (the raw log is the record). Empty/malformed lines are skipped.
- Each event is capped at 50,000 chars in the index; `log_read` reads from the raw file. Tool results can be large; `log_read` caps each entry at 40,000 chars.
- Incremental sync: only files whose size/mtime changed are re-parsed; vanished files are removed; a file that stops parsing has its stale rows removed. Current session file is synced on each tool call.
- Read-only toward session files (verified in tests and smoke).

### Gate details (advisory)

In thin mode only, `tool_call` runs `evaluateToolGate` and asks via `ctx.ui.confirm`; no UI ⇒ block.

Bash labels: recursive `rm` (`-r`/`-R`/`--recursive`), forced `rm` (`-f`/`--force`), `find -delete`, `sudo`, `git reset --hard`, `git push --force`/`-f`, `git clean -f`, `git checkout/restore .`, `chmod/chown 777`, `dd of=/dev/…`, `mkfs`, `drop/truncate database|schema|table`, `curl|wget … | sh`.

Protected paths (for `write`/`edit` and conservative bash write/delete detection): `.env` and `.env.*` except obvious templates (`example`, `sample`, `template`, `dist`), `credentials.json`, `secrets.json`, `secret.json`, `auth.json`, `id_rsa`, `id_ed25519`, `.netrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, paths under `.ssh/`, `.aws/`, `.git/`.

Known limits: quote/string false positives; commands that write through scripts, base64, python, etc.; plain `rm file` (not forced/recursive) is not gated; non-UI blocks; `.git` root itself not matched. It is a speed bump for an agent, not a security boundary. **Use a container/VM for untrusted code.**

## Non-goals in v0

No dynamic harness synthesis/evolution, no automatic memory extraction/wiki/dreaming, no transcript editing, no model-invoked compaction yet (`ctx.compact` exists; verify safe mid-turn first), no sandbox, no fork, no new session format, no model training. Pi's default compaction remains available as a fallback; thin mode does not alter compaction settings.

## Files

```
pi-thin/
  src/index.ts           Pi extension entry: flags/commands, hooks, 4 tools
  src/session-index.ts   SQLite FTS5 index over Pi JSONL sessions
  src/safety.ts          command/path pattern matching for the gate
  src/thin-mode.ts       thin prompt, prompt-options transform, state lookup
  src/context-meter.ts   usage totals + formatting
  tests/                 node:test unit + mock-ExtensionAPI integration tests
  scripts/rpc-smoke.mjs  live Pi RPC smoke (no model call)
  RESEARCH.md            verified API/source notes
  package.json           pi package manifest (pi.extensions)
```

No runtime imports from Pi host packages (only erased `import type`), so the modules run under plain Node's type stripping for tests. Tool parameter schemas are plain JSON Schema (TypeBox-compatible); Pi validates them.

## Verification results (2026-12-20)

1. **Unit/integration tests — 16/16 pass**
   ```bash
   cd pi-thin && node --test tests/
   ```
   Covers: session index sync/search/filter/read/list/update/delete, malformed lines, FTS query safety, root resolution, gate patterns, protected paths, thin prompt bounds/hiding, state lookup, context totals/formatting, and a mock `ExtensionAPI` exercising `/thin on|off`, `before_agent_start`, all four tools, gate confirm/block/no-UI, persisted restore, and `--thin` flag.
2. **Clean Pi prompt build** (Pi's own `buildSystemPromptSections` fed the transformed options):
   `sections = preamble, project_context, model, cwd`; `docs=false`, `rules=false`, `skills=false`, custom section absent, `contextFiles` preserved, preamble 135 words, no leaked rule/skill text. (Ad-hoc command; documented in final response.)
3. **Live Pi RPC smoke — PASS** (no model call, temp agent dir, `-ne -e`, temp skill):
   ```bash
   node scripts/rpc-smoke.mjs
   ```
   Verifies: extension loads in real Pi; `thin` command; `/thin status` reports off → on with active tools `bash, log_search, log_read, log_list, context_status`; `/thin off` restores `read, bash, edit, write`; `/skill:thin-test-skill` stays in `get_commands` before and after `/thin on`; RPC emits notifications/status as expected. (Expected stderr in temp agent dir: "No models available"; no model calls were made.)
4. **`--thin` CLI flag smoke — PASS** with temp agent dir: `/thin status` immediately reports `thin mode: on` and the thin tool loadout; a real field warning about no models is expected in that temp environment.

Not yet tested live: a model-driven tool call through `log_*`/`context_status` (covered by the mock `ExtensionAPI` integration test and real-index tests), and live `ctx.ui.confirm` in the TUI (RPC UI path is wired; unit test covers the handler). No model call was made in verification.

## Sources

- [../simple-harness-compendium.md](../simple-harness-compendium.md) — why this shape: Freehand, thin harnesses, the Dec 2026 agent-memory debate.
- [../pi-thin-harness.md](../pi-thin-harness.md) — design and decisions.
- `RESEARCH.md` — the Pi 1.10.0 API contracts and file paths this build relies on.
