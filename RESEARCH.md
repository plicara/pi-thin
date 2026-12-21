# pi-thin — verified Pi API notes

Researched 2026-12-20 against the installed Pi **1.10.0** (`/opt/homebrew/Cellar/pi-coding-agent/1.10.0/libexec/lib/node_modules/@earendil-works/pi-coding-agent`) and local Node **v26.15.1**.

Doc paths below are relative to the Pi package root (`$PI_ROOT`), e.g. `$PI_ROOT/docs/extensions.md`.

## Verified APIs used

| Need | Verified contract | Source |
| --- | --- | --- |
| Thin prompt | `pi.on("before_agent_start", …)` gives `event.systemPromptOptions` (mutable `NormalizedBuildSystemPromptOptions`: `customPrompt`, `selectedTools`, `hiddenTools`, `toolSnippets`, `toolGuidelines`, `promptGuidelines`, `appendSystemPrompt`, `sections`, `model`, `cwd`, `contextFiles`, `skills`). When `customPrompt` is set, `buildSystemPromptSections` skips the default `<tools>`, `<rules>`, and `<docs>` branches; it still adds project context, skills (if non-empty), model, and cwd. Setting `skills = []` removes the `<skills>` section; `sections = {}` removes extension custom sections. Pi diffs prompt sections and patches by name. | `docs/extensions.md` §Agent Events (`before_agent_start`); `dist/core/system-prompt.js` lines 60–118 |
| Hide skills, keep `/skill:name` | Skill prompt descriptions come from `options.skills` → `formatSkillsForPrompt`; command expansion uses `resourceLoader.getSkills()` in `_expandSkillCommand`, and `getCommands()` builds `/skill:<name>` entries from the resource loader, independent of the prompt options. Clearing `options.skills` hides descriptions from the model only. `enableSkillCommands` default is `true`. | `docs/skills.md`; `dist/core/agent-session.js` lines 1867–1885 and 2898–2925; `dist/core/settings-defaults.js` line 31 |
| Thin tool loadout | `pi.getActiveTools(): string[]`, `pi.setActiveTools(names): void`; unknown and hidden tools are ignored. Tools registered with `defaultActive: false` stay inactive until activated. Calling `setActiveTools` inside `before_agent_start` has the same effect as editing `selectedTools`. | `docs/extensions.md` §`pi.getActiveTools()` / `pi.setActiveTools()`; `dist/core/extensions/types.d.ts` lines 1355–1374 |
| Tools | `pi.registerTool({ name, label, description, promptSnippet?, promptGuidelines?, parameters, execute, defaultActive? })`; parameters are JSON Schema (TypeBox-compatible); `execute(toolCallId, params, signal, onUpdate, ctx)` returns `{ content, details }`. Tool results appear to the model in `content`; `details` is for state/rendering. `pi.registerTool` works during load and later. | `docs/extensions.md` §Custom Tools / Tool Definition |
| Commands / flags | `pi.registerCommand(name, { description, handler(args, ctx) })`; `pi.registerFlag(name, { type:"boolean", default, description })`; `pi.getFlag(name)`; `ctx.ui.notify(message, level)`. Commands can manage their own work; RPC mode executes extension commands from `prompt` records. | `docs/extensions.md` §`pi.registerCommand` / §`pi.registerFlag`; `docs/rpc-commands.md` §prompt |
| Persisting thin state | `pi.appendEntry(customType, data)` stores a custom entry that does **not** enter LLM context; `ctx.sessionManager.getBranch()` returns the active branch entries, including custom entries (`type:"custom"`, `customType`, `data`). Read the latest state entry on `session_start` (also after reload/resume). | `docs/extensions.md` §`pi.appendEntry`; `docs/session-format.md` §CustomEntry |
| Permission gate | `pi.on("tool_call", handler)` runs before each tool executes; return `{ block: true, reason }` to block; `event.toolName` and mutable `event.input`; `isToolCallEventType("bash", event)` narrows. `ctx.ui.confirm(title, message)` returns a boolean; check `ctx.hasUI` and block by default when false. RPC mode has `hasUI=true` and emits an `extension_ui_request` dialog. | `docs/extensions.md` §Tool Events / §ExtensionContext; `examples/extensions/permission-gate.ts`; `docs/rpc-extension-ui.md` |
| Session storage | Sessions are JSONL trees: header `{type:"session", version, id, timestamp, cwd}`, entries with `id`/`parentId`; `message` entries wrap `AgentMessage` (`user`, `assistant`, `toolResult`, …); `compaction` and `branch_summary` entries have `summary`/`usage`; `custom` entries do not enter context. Originals remain after compaction. Default root: `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`. | `docs/session-format.md`; `dist/core/session-manager.js` lines 285–304 |
| Session roots | Agent dir from `PI_CODING_AGENT_DIR` or `~/.pi/agent`; custom session location from `PI_CODING_AGENT_SESSION_DIR` (or the settings `sessionDir`); current session file via `ctx.sessionManager.getSessionFile()`, current cwd via `getCwd()`. Index all session roots (all sessions) plus the current session directory; `scope: "cwd"` filters by header `cwd`. | `docs/environment-variables.md` lines 81–83; `dist/config.js` lines 517–562; `dist/core/session-manager.js` |
| Context usage | `ctx.getContextUsage()` returns `{ tokens: number \| null, contextWindow: number, percent: number \| null }`. Assistant message `usage` and compaction/branch-summary `usage` carry `input`, `output`, `cacheRead`, `cacheWrite`, `cost.total`. | `dist/core/extensions/types.d.ts` lines 223–229; `@earendil-works/pi-ai` `Usage`; `examples/extensions/custom-footer.ts` |
| Package manifest | A package is an ordinary directory; `package.json` can declare `pi.extensions: ["./src/index.ts"]`; host-provided modules are peer deps, not bundled. Explicit `-e` loads even with `-ne`. | `docs/packages.md` §Create a package / §Declare dependencies; `docs/cli.md` §Resources |
| Runtime | Local Node v26.15.1 imports `.ts` directly (type stripping), and `node:sqlite` (`DatabaseSync`) with FTS5 works (`CREATE VIRTUAL TABLE … USING fts5`). Extension modules are loaded by Pi's jiti, so TypeScript is fine. | local probes 2026-12-20 |

## Decisions confirmed with the user

1. **Match Freehand:** thin mode uses `bash` only (plus extension-owned memory/meter tools), no read/edit/write; no Pi docs/rules/workflow prompt.
2. **All sessions:** index every Pi session file under the session roots (Hatchery's cross-session setup: current agent dir sessions + custom session dir + current session dir); optional `scope: "cwd"` narrows to the current working directory.
3. **Gate defaults:** confirm destructive bash commands; confirm writes to protected paths; block when no UI; advisory only, not a sandbox.
4. **Skills:** hide skill descriptions from the thin prompt (`options.skills = []`) and drop custom sections; keep `/skill:<name>` commands and expansion intact.
5. **Build order:** all four pieces (thin mode, memory search, context status, gate) as one small extension, plus tests and docs.

## Plan implications

- Pure modules with **no host runtime imports** (`session-index.ts`, `safety.ts`, `thin-mode.ts`, `context-meter.ts`) are testable under `node --test` with Node's `.ts` import support.
- Tool parameter schemas are plain JSON Schema literals for the same reason; Pi validates them with pi-schema.
- The extension entry (`index.ts`) imports only local modules + Node built-ins (host types are `import type`, erased). That lets an integration test import it with a mock `ExtensionAPI` and exercise commands, hooks, tools, state, and gate without a model call.
- A live RPC check (`pi --mode rpc -ne -e ./pi-thin/src/index.ts`) verifies actual loading and `/thin` command handling; no model call is needed if we only issue extension commands.

## Known boundaries / pitfalls

- Extension runs with the user's OS permissions and can read files/credentials; the permission gate is pattern matching, not a sandbox. Use a container/VM for untrusted code.
- `before_agent_start` runs on every run; keep the transform cheap and idempotent.
- `ctx.getContextUsage()` can return `tokens: null` right after compaction; display “unknown”.
- Session index is local and disposable; raw JSONL files are read-only inputs. Index DB under the agent dir; chmod 700 dir/600 file where possible.
- FTS5 query text must be safely tokenized/quoted; fall back from AND to OR; never interpolate raw user input into SQL.
- `pi.setActiveTools` restores the saved list on `/thin off`; if a saved tool is gone/unknown Pi ignores it. Never deactivate tools outside thin mode.
- `applyThinPromptOptions` must preserve `contextFiles` (AGENTS.md) and user project context — it only removes vendor docs/rules/skill descriptions/custom sections.
