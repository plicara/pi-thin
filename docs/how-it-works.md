# How it works

[← README](../README.md)

pi-thin is a Pi extension. The `pi-thin` command runs a pinned copy of Pi with that extension built in and thin mode on by default.

## Prompt and tools

- The prompt is about 135 words, including the tool list. Pi's docs, rules, custom sections and skill descriptions are left out. `AGENTS.md`, model and working-folder sections stay.
- Pi's `read`, `edit` and `write` and other packages' tools are switched off. This is enforced before every run, because some packages switch their tools on again each time.
- Skills are hidden from the prompt, but `/skill:<name>` still works.
- No usage line is injected into the prompt, which would disturb the prompt cache every turn. The model calls `context_status` when it matters.

## Memory

The raw session files are the record. pi-thin only reads them, and builds a disposable SQLite full-text index at `<agent dir>/thin/index.sqlite`, readable only by you. Delete it to rebuild from scratch.

Sessions come from the agent folder's `sessions/`, `PI_CODING_AGENT_SESSION_DIR` (normal Pi only), the `sessionDir` setting, the current session's folder, and any `thin.extraSessionDirs`.

**What is indexed**

- Every regular `*.jsonl` file in those folders, on all branches, including messages from before a compaction. Symlinks and malformed lines are skipped.
- User and assistant text, tool calls and results, bash commands with their output, summaries, and custom messages. System prompts and thinking are left out.
- Long entries in full, in chunks of about 8,000 characters. A search returns each entry once, at its best match.
- Forked sessions, which repeat their parent's entries. A search returns one copy, and none if the entry is already in context.
- Not pi-thin's own tool calls. Pi saves a call before running it, so `log_search` would find its own query first. `log_read` still shows them.

**Keeping it current**

- The index updates when a memory tool is used, and only changed files are read again.
- An outdated or damaged index is rebuilt on first use.
- Several Pi processes can share one index. One updates it while the others wait.

## Context limit and compaction

While thin mode is on, the context is capped at 400k tokens. Change it for a run with `--thin-context 250k`. Past the limit, pi-thin summarizes the older messages between two turns and keeps about the last 20k tokens word for word, using Pi's own summary code. The task carries on without being interrupted.

The full text stays in the session file, so `log_search` with `scope: "session"` still finds what the summary dropped; each summary says so. There is no practical limit on session length: compaction repeats as needed, and re-indexing a 50 MB session takes about 1.5 s.

This lives in the extension, not in Pi's settings, so normal Pi sessions are unaffected. Pi's own compaction still applies near the model's full window, which covers models smaller than the cap. The check runs after each turn, so the first request after resuming a session that is already over the limit is sent in full. Pi estimates the size of new tool output, so dense data can overshoot the limit by some tens of thousands of tokens.

## Dates

Entries are stored with Pi's UTC timestamps. The tools show them in local time with weekday and age, such as `Tue 2026-12-08 11:04 (13 days ago)`. `log_search`, `log_list` and `context_status` also give the current time, since nothing else in the thin prompt does.

## Confirmation before risky commands

In thin mode, a command that matches the rules below needs a yes from you. Without a UI it is blocked.

**Commands:** recursive `rm` (`-r`/`-R`/`--recursive`), forced `rm` (`-f`/`--force`), `find -delete`, `sudo`, `git reset --hard`, `git push --force`/`-f`, `git clean -f`, `git checkout/restore .`, `chmod/chown 777`, `dd of=/dev/…`, `mkfs`, `drop/truncate database|schema|table`, and downloads that are run: `curl|wget … | sh`, `bash -c "$(curl …)"`, `bash <(curl …)`, `curl … | python3`, `echo "$(curl …)" | sh`. A download counts only where it becomes code, so `curl … | python3 parse.py`, `curl … | bash x.sh` and a poll like `bash -c 'until [ "$(curl …)" = ok ]; …'` pass. Inline shell code after a pipe (`curl … | bash -c '…'`, `curl … | ssh host '…'`) always asks, because it may run what it reads.

**Protected paths** (for `write`/`edit` and conservative bash write/delete detection): `.env` and `.env.*` except obvious templates (`example`, `sample`, `template`, `dist`), `credentials.json`, `secrets.json`, `secret.json`, `auth.json`, `id_rsa`, `id_ed25519`, `.netrc`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, paths under `.ssh/`, `.aws/`, `.git/`.

Without a UI a match is a hard block, so the gate avoids matching text that is only data. `src/shell-words.ts` splits the command first. Quoted strings and heredoc bodies count only when something in the command would run them (`bash -c`, `trap`, `python`, `psql`, `./x.sh`, …), text given to commands like `grep`, `echo` and `man` counts only when it may be run later (or is a program they start, as in `rg --pre CMD`), and protected paths count only as redirect targets or arguments of a writing command. Input it cannot parse falls back to matching the raw text.

**Known limits:** commands that write through scripts, base64, python, etc.; a download saved to a file and then run, or piped out of a group (`(curl …) | sh`) or into `>(sh)`, or run by a tool the gate does not know as an interpreter (`uv run -`, `npx tsx -`, `builtin source /dev/stdin`); plain `rm file` (not forced/recursive) is not gated; `git push origin +ref`, `git checkout -- <dir>` and publish/deploy commands are not gated. It is a speed bump for an agent, not a security boundary. **Use a container/VM for untrusted code.**

## Left out on purpose

- **A fork of Pi.** Pi is a pinned dependency.
- **Automatic memory extraction or summaries.** The raw log is searched instead.
- **Compaction started by the model.** Pi's `ctx.compact` aborts the current run.
- **A sandbox, a new session format, or a harness that rewrites itself.**
