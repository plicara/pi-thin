# pi-thin

A coding agent with most of the harness taken away: a short prompt, `bash` as the only working tool, and full-text search over every past session, so the model can look things up instead of being told. It is built on [Pi](https://github.com/earendil-works/pi) and runs as its own command or as a Pi extension.

```bash
npm install -g git+https://github.com/plicara/pi-thin.git
pi-thin
```

**v0.2.0 — verified against Pi 1.10.0 / Node 26.15.1.** An experiment: it runs correctly, but there is no evidence yet that it works better than default Pi.

## What it does

**Thin mode** is on by default in the `pi-thin` command and opt-in when used as an extension:

| Piece | Thin mode behavior |
| --- | --- |
| Prompt | ~135-word descriptive prompt (including the model's tool list): minimal loop, bash, raw-log memory tools, context meter, "reply without a tool when done". No Pi docs, rules, workflow, custom sections, or skill descriptions. |
| Tools | `bash` only, plus `log_search`, `log_read`, `log_list`, `context_status`. Built-in `read`/`edit`/`write` and other packages' tools are deactivated while thin mode is on. This is enforced before every run, because some packages activate their tools again each time. |
| Skills | Skill descriptions are hidden from the prompt (`skills = []`), but skill loading/expansion and `/skill:<name>` commands keep working. |
| Project context | `AGENTS.md`/project context, model, and cwd sections are preserved. |
| Memory | Read-only search over **all** raw Pi session JSONL files (SQLite FTS5). No write-time extraction, no auto-summaries, no memory daemon. Raw session files are never modified. |
| Meter | `context_status` reports context tokens/window/percent, cumulative input/output/cache/cost, assistant message count, elapsed, model, session id, and cwd. The footer shows usage against the limit after each turn, such as `thin 120k/400k`. |
| Authority gate | In thin mode, destructive bash commands and writes to protected paths require `ctx.ui.confirm()`; without a UI they are blocked. Advisory pattern matching — **not a sandbox**. |
| Persistence | Thin on/off state and the prior tool list are stored as a `pi-thin-mode` custom session entry; `/resume`, reload and `/tree` navigation follow the state recorded on the active branch, for tools, prompt and status together. As an extension, new sessions are normal unless Pi was started with `--thin`; in the `pi-thin` command they are thin. |

## Install

### As its own command

`pi-thin` brings its own pinned copy of Pi (about 165 MB) and keeps settings, logins and sessions in `~/.pi-thin/agent`. It never uses `~/.pi/agent`, so an existing Pi setup is left alone. Run `/login` on first use.

| To | Run |
| --- | --- |
| Install or update, Pi included | `npm install -g git+https://github.com/plicara/pi-thin.git` |
| Update installed extensions | `pi-thin update --extensions` |
| Use another folder | `PI_THIN_DIR=/some/folder pi-thin` |
| Remove it | `npm rm -g pi-thin`, then delete `~/.pi-thin` |

It takes the same options and subcommands as `pi`. A few things to know:

- npm may warn that an install script of `protobufjs` was skipped. pi-thin works without it.
- Some screens still say "pi". That name comes from Pi's own package.
- Personal instructions go in `~/.pi-thin/agent/AGENTS.md`. A trusted project's `.pi/` folder and skills in `~/.agents/skills` are shared with Pi.
- Running `pi` from inside a pi-thin session uses pi-thin's folder, because Pi passes its folder on to the processes it starts.

### As a Pi extension

| To | Run |
| --- | --- |
| Try it once, changing no settings | `pi -e git:github.com/plicara/pi-thin --thin` |
| Try it without your other packages | `pi -ne -e git:github.com/plicara/pi-thin --thin` |
| Install it for every session | `pi install git:github.com/plicara/pi-thin` |
| Remove it | `pi remove git:github.com/plicara/pi-thin` |
| Run a local clone | `pi -e ./src/index.ts --thin` |

Installing adds the package to `~/.pi/agent/settings.json`. Pi still starts in normal mode; thin mode comes on with `/thin on` or `--thin`. Extensions run with your permissions, so review the code first.

With a prompt on the command line, put `--thin` before another option (`pi --thin -p "…"`) or end the options with `--`. Pi reads the word after an extension flag as its value, so `pi -p --thin "…"` drops the prompt and exits without an error.

### Searching other sessions

`log_search` covers the sessions in its own folder. To include others, such as those from normal Pi, add this to `~/.pi-thin/agent/settings.json`. They are only read, and the index stays in pi-thin's folder.

```json
{ "thin": { "extraSessionDirs": ["~/.pi/agent/sessions"] } }
```

**Privacy:** in thin mode the model can search all past sessions it has access to, from every project. Whatever it finds is sent to the provider of the model you are using.

With a prompt on the command line, put `--thin` before another option (`pi --thin -p "…"`) or end the options with `--`. Pi reads the word after an extension flag as its value, so `pi -p --thin "…"` drops the prompt and exits without an error.

## Usage

```
/thin            toggle thin mode
/thin on         enable (saves current active tools, switches to bash + log_* + context_status)
/thin off        disable and restore the saved tools
/thin status     show on/off, active tools, thin tools, saved tools, prompt length note
```

`--thin` enables thin mode at session start (after session start restores any persisted state; an explicit flag wins when off).

Once thin:

- `log_search(query, limit?, scope?, role?, since?, until?, sort?)` — FTS5 over all indexed session events. Default `scope: "all"`; `"cwd"` restricts to sessions whose header cwd equals the current cwd; `"session"` to the current conversation. `since`/`until` are local dates (`YYYY-MM-DD`, inclusive), and `sort: "oldest"` shows when something first came up. Hits from the current conversation are marked, because similar sessions can hold different values. Roles: `user`, `assistant`, `tool`, `summary`, `custom`. Returns ranked snippets, session name/id/cwd/time, entry id, and a ready-to-call `log_read(...)` hint that points at the matching part of a long entry. Entries of the current session that are still in context are left out: the user's own question contains every search word and would hide the older answers. Entries dropped by compaction stay searchable.
- `log_read(session, entryId, before?, after?, offset?)` — reads a raw entry and up to 5 neighbours each way from the session JSONL. `session` may be an id or unique prefix of at least 4 characters. The whole result stays under Pi's 50 KB / 2000-line tool limit, with most of it reserved for the requested entry. Anything cut short ends with the exact `log_read(… offset=N)` call that continues it, so a long entry can always be read in full.
- `log_list(limit?)` — recent indexed sessions (newest first) with name, cwd, start time, event count.
- `context_status()` — the model-visible meter. There is deliberately no always-on injected meter line in v0 (avoids per-turn prompt/cache churn); the model calls this when it matters, and the footer shows usage after each turn.

All session paths come from the current agent dir's `sessions/`, `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir` setting if set, the directory of the current session file, and any `thin.extraSessionDirs`. The index lives at `<agent dir>/thin/index.sqlite` (dir mode 0700, file 0600 where supported); delete it to rebuild from scratch. Index size is disposable; raw JSONL is source of truth.

### Memory index details

- Indexes every regular `*.jsonl` under session roots; skips symlinks.
- Extracts: user text; assistant text + `[tool call] name: args`; tool results (`[tool result: name]`); bashExecution (`$ command` + output); compaction/branch summaries; custom messages. Skips system prompt entries and thinking blocks.
- Indexes raw entries from all branches in each file, including pre-compaction originals (the raw log is the record). Empty/malformed lines are skipped.
- Long entries are indexed in full, in chunks of about 8,000 chars. A search returns each entry once, at its best chunk. Tool-call arguments are indexed with line breaks intact, because in thin mode the bash commands are the edits.
- pi-thin's own tool calls and results are not indexed: Pi saves a call before running it, so `log_search` would otherwise find its own query first. `log_read` still shows them.
- An index built by an older version, or one that is damaged, is rebuilt on first use. Several Pi processes can share it: one updates it while the others wait, then reuse the result.
- Incremental sync: only files whose size/mtime changed are re-parsed; vanished files are removed; a file that stops parsing has its stale rows removed. Current session file is synced on each tool call.
- Read-only toward session files (verified in tests and smoke).

### Context limit and compaction

While thin mode is on, the context is capped at 400k tokens. Change it for a run with `--thin-context 250k`. Past the limit, pi-thin summarizes the older messages between two turns and keeps about the last 20k tokens word for word, using Pi's own summary code. The task carries on without being interrupted.

The full text stays in the session file, so `log_search` with `scope: "session"` still finds what the summary dropped; each summary says so. There is no practical limit on session length: compaction repeats as needed, and re-indexing a 50 MB session takes about 1.5 s.

This lives in the extension, not in Pi's settings, so normal Pi sessions are unaffected. Pi's own compaction still applies near the model's full window, which covers models smaller than the cap. The check runs after each turn, so the first request after resuming a session that is already over the limit is sent in full.

### Dates

Entries are stored with Pi's UTC timestamps. The tools show them in local time with weekday and age, such as `Tue 2026-12-08 11:04 (13 days ago)`. `log_search`, `log_list` and `context_status` also give the current time, since nothing else in the thin prompt does.

### Gate details (advisory)

In thin mode only, `tool_call` runs `evaluateToolGate` and asks via `ctx.ui.confirm`; no UI ⇒ block.

Bash labels: recursive `rm` (`-r`/`-R`/`--recursive`), forced `rm` (`-f`/`--force`), `find -delete`, `sudo`, `git reset --hard`, `git push --force`/`-f`, `git clean -f`, `git checkout/restore .`, `chmod/chown 777`, `dd of=/dev/…`, `mkfs`, `drop/truncate database|schema|table`, `curl|wget … | sh`.

Protected paths (for `write`/`edit` and conservative bash write/delete detection): `.env` and `.env.*` except obvious templates (`example`, `sample`, `template`, `dist`), `credentials.json`, `secrets.json`, `secret.json`, `auth.json`, `id_rsa`, `id_ed25519`, `.netrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, paths under `.ssh/`, `.aws/`, `.git/`.

Without a UI a match is a hard block, so the gate avoids matching text that is only data. `src/shell-words.ts` splits the command first. Quoted strings and heredoc bodies count only when something in the command would run them (`bash -c`, `trap`, `python`, `psql`, `./x.sh`, …), and protected paths count only as redirect targets or arguments of a writing command. Input it cannot parse falls back to matching the raw text.

Known limits: commands that write through scripts, base64, python, etc.; plain `rm file` (not forced/recursive) is not gated; `git push origin +ref`, `git checkout -- <dir>` and publish/deploy commands are not gated. It is a speed bump for an agent, not a security boundary. **Use a container/VM for untrusted code.**

## Non-goals in v0

No dynamic harness synthesis/evolution, no automatic memory extraction/wiki/dreaming, no transcript editing, no model-invoked compaction yet (`ctx.compact` aborts the current run; the 400k cap shows a way around that), no sandbox, no fork (Pi is a pinned dependency), no new session format, no model training. Pi's default compaction stays in place as a fallback.

## Files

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
  RESEARCH.md            verified API/source notes
  package.json           pi package manifest (pi.extensions)
```

No runtime imports from Pi host packages (only erased `import type`), so the modules run under plain Node's type stripping for tests. Tool parameter schemas are plain JSON Schema (TypeBox-compatible); Pi validates them.

## Verification results (2026-12-21)

1. **Unit/integration tests — 36/36 pass**
   ```bash
   node --test tests/
   ```
   Covers: session index sync/search/filter/read/list/update/delete, malformed lines, FTS query safety, root resolution, gate patterns, protected paths, thin prompt bounds/hiding, state lookup, context totals/formatting, and a mock `ExtensionAPI` exercising `/thin on|off`, `before_agent_start`, all four tools, gate confirm/block/no-UI, persisted restore, and `--thin` flag.
2. **Clean Pi prompt build** (Pi's own `buildSystemPromptSections` fed the transformed options):
   `sections = preamble, project_context, model, cwd`; `docs=false`, `rules=false`, `skills=false`, custom section absent, `contextFiles` preserved, preamble 135 words, no leaked rule/skill text. (Ad hoc.)
3. **Live Pi RPC smoke — PASS** (no model call, temp agent dir, `-ne -e`, temp skill):
   ```bash
   node scripts/rpc-smoke.mjs
   ```
   Verifies: extension loads in real Pi; `thin` command; `/thin status` reports off → on with active tools `bash, log_search, log_read, log_list, context_status`; `/thin off` restores `read, bash, edit, write`; `/skill:thin-test-skill` stays in `get_commands` before and after `/thin on`; RPC emits notifications/status as expected. (Expected stderr in temp agent dir: "No models available"; no model calls were made.)
4. **`--thin` CLI flag smoke — PASS** with temp agent dir: `/thin status` immediately reports `thin mode: on` and the thin tool loadout; a real field warning about no models is expected in that temp environment.

5. **End-to-end suite — 21/21 as an extension, 25/25 as a command** (real Pi, scripted local model, temporary home folders, no cost):
   ```bash
   node scripts/e2e.mjs            # the extension in the installed `pi`
   node scripts/e2e.mjs --command  # the standalone command, packed and installed fresh
   node scripts/e2e.mjs cap gate   # only scenarios whose name contains a word
   ```
   Checks what Pi really sends to the model: toggling, restart, new/switched/forked sessions, search filters, reading a long entry to its end, gate answers, print mode, and the context cap (mid-task, on the final answer, the 400k default, failed summary, Escape, a message sent meanwhile, resuming over the limit, alongside `/compact`). Also a damaged index and four Pi processes sharing a cold one; both failed before the fixes of 2026-12-21. For the command it also checks that nothing in the normal Pi folder changes, even with Pi's environment variables pointing there, and that `update`, `install`, `list` and `remove` act on pi-thin's own folder.
6. **Gate against 509 real bash calls from local Pi logs** (ad hoc): 24 flagged, all forced or recursive `rm`. The first version flagged 50, including 29 "protected path" hits where nothing protected was written.

7. **Real model (DeepSeek V4.1 Flash 1214), made-up session logs** (ad hoc): a small bug fix, a question answered only by older sessions, and gated commands, with and without other packages installed. `ctx.ui.confirm` was checked in the TUI both ways: yes ran the command, no blocked it.
8. **Recovery after compaction, real model** (ad hoc, limit forced to 30k, lookalike data in other sessions): before hits were marked, 3 of 4 runs found the right value and one answered from another session. With marking and `scope: "session"`, all 3 runs that compacted were right.
9. **Context cap, real model** (ad hoc, `--thin-context 30k`): 3 of 3 runs compacted twice mid-task, carried on, and recovered a dropped detail from the log. With thin mode off the same session was not compacted.
10. **The 400k default, real model** (ad hoc): one session printed 24 files of random data, was compacted at about 409k in 6 s, finished the job, still knew a fact from its first message, and recovered an exact value from the third file through the log. Pi estimates new tool output at 4 characters per token, so dense data can overshoot the cap by some tens of thousands of tokens.
11. **Memory and coding together, real model** (ad hoc): a policy agreed in one old session and replaced in a later one had to be found and implemented. 4 of 4 runs used the newer one and gave its date. One of them ran in the TUI, followed by resume, both gate answers, a compaction, Escape, `/thin off` and `/new`. The installed `pi-thin` command did the same task correctly in the TUI.

These are small runs that show the pieces work. They say nothing yet about whether thin mode does better than default Pi; that still needs a side-by-side comparison.

## Sources

`RESEARCH.md` lists the Pi 1.10.0 API contracts and file paths this build relies on.

## Upgrading Pi

The version is pinned in `peerDependencies`, because many Pi releases contain breaking changes. A global npm install brings that version along, while `pi install` skips it and uses the Pi that is running. To upgrade, raise the pin and run `npm test` and `npm run smoke`.

## License

[MIT](LICENSE)
