# Usage

[← README](../README.md)

## Standalone command

`pi-thin` brings its own pinned copy of Pi (about 165 MB) and keeps settings, logins and sessions in `~/.pi-thin/agent`. It never uses `~/.pi/agent`, so an existing Pi setup is left alone. Run `/login` on first use.

| To | Run |
| --- | --- |
| Install or update, Pi included | `npm install -g git+https://github.com/plicara/pi-thin.git` |
| Update installed extensions | `pi-thin update --extensions` |
| Use another folder | `PI_THIN_DIR=/some/folder pi-thin` |
| Remove it | `npm rm -g pi-thin`, then delete `~/.pi-thin` |

It takes the same options and subcommands as `pi`.

- npm may warn that an install script of `protobufjs` was skipped. pi-thin works without it.
- Some screens still say "pi". That name comes from Pi's own package.
- Personal instructions go in `~/.pi-thin/agent/AGENTS.md`. A trusted project's `.pi/` folder and skills in `~/.agents/skills` are shared with Pi.
- Running `pi` from inside a pi-thin session uses pi-thin's folder, because Pi passes its folder on to the processes it starts.

## As a Pi extension

| To | Run |
| --- | --- |
| Try it once, changing no settings | `pi -e git:github.com/plicara/pi-thin --thin` |
| Try it without your other packages | `pi -ne -e git:github.com/plicara/pi-thin --thin` |
| Install it for every session | `pi install git:github.com/plicara/pi-thin` |
| Remove it | `pi remove git:github.com/plicara/pi-thin` |
| Run a local clone | `pi -e ./src/index.ts --thin` |

Installing adds the package to `~/.pi/agent/settings.json`. Pi still starts in normal mode; thin mode comes on with `/thin on` or `--thin`. Extensions run with your permissions, so review the code first.

With a prompt on the command line, put `--thin` before another option (`pi --thin -p "…"`) or end the options with `--`. Pi reads the word after an extension flag as its value, so `pi -p --thin "…"` drops the prompt and exits without an error.

## Searching other sessions

`log_search` covers the sessions in its own folder. To include others, such as those from normal Pi, add this to `~/.pi-thin/agent/settings.json`. They are only read, and the index stays in pi-thin's folder.

```json
{ "thin": { "extraSessionDirs": ["~/.pi/agent/sessions"] } }
```

**Privacy:** in thin mode the model can search all past sessions it has access to, from every project. Whatever it finds is sent to the provider of the model you are using.

## Commands

| Command | Effect |
| --- | --- |
| `/thin` | Toggle thin mode |
| `/thin on` | Remember the active tools and switch to thin mode |
| `/thin off` | Restore the remembered tools |
| `/thin status` | Show whether it is on, and which tools are active and saved |

`--thin` starts a session in thin mode, even if it was saved with thin mode off. `--thin-context 250k` changes the context limit for one run.

The choice is saved in the session, so `/resume`, reload and `/tree` restore it. New sessions start thin in the `pi-thin` command. In normal Pi they start thin only if Pi was started with `--thin`.

The footer shows usage against the limit after each turn, such as `thin 120k/400k`.

## The model's tools

The model uses these alongside `bash`.

| Tool | Purpose |
| --- | --- |
| `log_search(query, limit?, scope?, role?, since?, until?, sort?)` | Search past sessions |
| `log_read(session, entryId, before?, after?, offset?)` | Read one entry in full, with up to 5 neighbours each way |
| `log_list(limit?)` | List recent sessions, newest first |
| `context_status()` | Tokens, cost, elapsed time, model and session |

**`log_search` options**

- `scope`: `"all"` (default), `"cwd"` for sessions from the current folder, or `"session"` for the current conversation.
- `role`: `user`, `assistant`, `tool`, `summary` or `custom`.
- `since` / `until`: local dates as `YYYY-MM-DD`, inclusive.
- `sort: "oldest"`: shows when something first came up.

Entries with every search word come first. If they do not fill the list, entries with only some of the words follow, marked as partial matches. Each result includes the `log_read(…)` call that opens it. Hits from the current conversation are marked, because similar sessions can hold different values. Entries still in context are left out, since the user's own question would match every search word; entries dropped by compaction stay searchable.

**`log_read`** accepts a session id or a unique prefix of at least 4 characters. Results stay under Pi's limit of 50 KB or 2,000 lines, and anything cut short ends with the call that continues it.
