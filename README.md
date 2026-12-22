# pi-thin

pi-thin is a minimal coding agent for your terminal. It gives the model a shell, a short prompt and a searchable history of your past sessions, then gets out of the way. Built on [Pi](https://github.com/earendil-works/pi).

<p align="center"><img src="docs/images/terminal.svg" width="720" alt="pi-thin searching past sessions to answer why a retry policy was changed"></p>

## 🚀 Getting started

Install with npm (requires Node.js 22.19 or newer):

```bash
npm install -g git+https://github.com/plicara/pi-thin.git
```

Start it in your project:

```bash
cd /path/to/project
pi-thin
```

Run `/login` to connect a subscription or API key, then give it a task:

- `Fix the failing test in the payments module`
- `Why did we change the courier retry policy?`
- `Pick up the refactor we started last week`

## ✨ Features

- **Bash only:** the model reads, edits and runs everything through the shell.
- **Session memory:** full-text search across all your past sessions, so it can look up what was decided and when.
- **Short prompt:** about 135 words, plus your `AGENTS.md`.
- **Long sessions:** context is compacted at 400k tokens, and the full history stays searchable.
- **Confirmation prompts:** asks before commands like `rm -rf` and `git push --force`.
- **Works alongside Pi:** keeps its own settings and sessions in `~/.pi-thin`, or [runs as a Pi extension](docs/usage.md#as-a-pi-extension).

## 💡 Why

Coding agents keep gaining tools, rules and instructions. As models improve, they may need less of it. pi-thin takes most of the harness away to see how far a capable model gets with a shell and its own history.

It is an early experiment, and has not been benchmarked against other agents.

## 🔒 Security

pi-thin runs with your user's permissions. Confirmation prompts catch common mistakes, but they are not a sandbox, so run it in a container when working with untrusted code.

Session search covers every project. Whatever the model reads from past sessions is sent to your model provider.

## 📚 Documentation

- [Usage](docs/usage.md): installation options, commands, configuration and updating
- [How it works](docs/how-it-works.md): the prompt, session memory, compaction and confirmations
- [Development](docs/development.md): code layout, testing and upgrading Pi

## License

[MIT](LICENSE)
