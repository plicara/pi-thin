# pi-thin

A coding agent that gets out of the model's way. It has a very short prompt, one working tool (`bash`), and a searchable memory of every past session.

```bash
npm install -g git+https://github.com/plicara/pi-thin.git
pi-thin
```

Run `/login` the first time, then work as usual. It is built on [Pi](https://github.com/earendil-works/pi) but keeps its own settings, logins and sessions in `~/.pi-thin`, so an existing Pi setup is left alone.

## 💬 What it's like

> **You:** We settled the retry policy in an earlier session. Look it up and implement it.
>
> **pi-thin:** Done, and the test passes. The current policy is 4 attempts, starting at 250 ms and tripling each time. It was decided on Tuesday 2026-12-08 and replaced the one from 2026-11-24.

It found that by searching the raw logs of old sessions. (Shortened from a test run on made-up sessions.)

## 🧩 What you get

- **Short prompt:** about 135 words. Your `AGENTS.md` files still apply.
- **Just bash:** no separate read, edit or write tools.
- **Memory:** full-text search over past sessions, with dates.
- **Long sessions:** older messages are summarized at 400k tokens, and the originals stay searchable.
- **Asks first:** confirms before risky commands such as `rm -rf` or `git push --force`.

> [!WARNING]
> The confirmation is a speed bump, not a sandbox. Use a container for untrusted code. Anything a memory search finds, from any project, is sent to your model's provider.

## ⌨️ Everyday commands

| To | Run |
| --- | --- |
| Use Pi's normal prompt and tools in this session | `/thin off` |
| Turn thin mode back on | `/thin on` |
| Update | the install command again |
| Uninstall | `npm rm -g pi-thin`, then delete `~/.pi-thin` |

Already use Pi? You can [run pi-thin as an extension](docs/usage.md#as-a-pi-extension) or [let it search your Pi sessions](docs/usage.md#searching-other-sessions).

## 🧪 Status

This is an experiment in how little harness a capable model needs. It works and is tested, but we don't know yet whether it does better than default Pi.

## 📚 More

- [Usage](docs/usage.md): install options, settings, commands and the model's tools
- [How it works](docs/how-it-works.md): prompt, memory index, context limit, confirmation rules
- [Development](docs/development.md): code layout, tests and results, upgrading Pi
- [Research notes](RESEARCH.md): the Pi APIs this relies on

[MIT](LICENSE) license.
