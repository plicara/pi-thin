/**
 * pi-thin — a thin, memory-literate Pi extension.
 *
 * - /thin on|off|status (and --thin) toggles a bash-only thin harness with a
 *   short, descriptive prompt (no Pi docs/rules/skill descriptions).
 * - All-session raw-log search tools backed by disposable SQLite FTS5.
 * - context_status meter.
 * - Ask-first gate for destructive bash commands and protected paths.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	SessionIndex,
	resolveSessionRoots,
	type ReadResult,
	type SearchHit,
	type SessionSummary,
} from "./session-index.ts";
import {
	PI_DEFAULT_TOOLS,
	THIN_MODE_CUSTOM_TYPE,
	THIN_TOOL_NAMES,
	applyThinPromptOptions,
	findThinModeState,
} from "./thin-mode.ts";
import { evaluateToolGate } from "./safety.ts";
import { formatContextStatus, summarizeBranch } from "./context-meter.ts";

const FLAG_NAME = "thin";
const STATUS_KEY = "thin";

const LOG_SEARCH_PARAMS = {
	type: "object",
	properties: {
		query: {
			type: "string",
			description: "Words or a phrase to find in raw session history",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 25,
			description: "Maximum hits to return (default 8, max 25)",
		},
		scope: {
			type: "string",
			enum: ["all", "cwd"],
			description: "Search all indexed Pi sessions (default) or only this working directory",
		},
		role: {
			type: "string",
			enum: ["user", "assistant", "tool", "summary", "custom"],
			description: "Optional filter by event role",
		},
	},
	required: ["query"],
	additionalProperties: false,
} as const;

const LOG_READ_PARAMS = {
	type: "object",
	properties: {
		session: {
			type: "string",
			description: "Session id from log_search/log_list, or a unique prefix (at least 4 characters)",
		},
		entryId: {
			type: "string",
			description: "Entry id returned by log_search/log_read",
		},
		before: {
			type: "integer",
			minimum: 0,
			maximum: 5,
			description: "Neighbouring entries to include before (default 1, max 5)",
		},
		after: {
			type: "integer",
			minimum: 0,
			maximum: 5,
			description: "Neighbouring entries to include after (default 1, max 5)",
		},
	},
	required: ["session", "entryId"],
	additionalProperties: false,
} as const;

const LOG_LIST_PARAMS = {
	type: "object",
	properties: {
		limit: {
			type: "integer",
			minimum: 1,
			maximum: 50,
			description: "Number of recent sessions to list (default 10, max 50)",
		},
	},
	additionalProperties: false,
} as const;

const CONTEXT_STATUS_PARAMS = {
	type: "object",
	properties: {},
	additionalProperties: false,
} as const;

function expandHome(input: string): string {
	if (input === "~") return process.env.HOME ?? input;
	if (input.startsWith("~/")) return resolve(process.env.HOME ?? "", input.slice(2));
	return input;
}

function agentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	if (env && env.trim()) return resolve(expandHome(env.trim()));
	return join(homedir(), ".pi", "agent");
}

function thinToolNames(): string[] {
	return [...THIN_TOOL_NAMES];
}

function safeCwd(ctx: ExtensionContext): string {
	try {
		const cwd = ctx.sessionManager.getCwd();
		if (typeof cwd === "string" && cwd) return cwd;
	} catch {
		// Fall back to the process context cwd.
	}
	return ctx.cwd ?? process.cwd();
}

function safeSessionFile(ctx: ExtensionContext): string | undefined {
	try {
		const file = ctx.sessionManager.getSessionFile();
		return typeof file === "string" && file ? file : undefined;
	} catch {
		return undefined;
	}
}

function safeSessionId(ctx: ExtensionContext): string | null {
	try {
		const id = ctx.sessionManager.getSessionId();
		return typeof id === "string" && id ? id : null;
	} catch {
		return null;
	}
}

function getSessionRoots(pi: ExtensionAPI, ctx: ExtensionContext): string[] {
	let settingsSessionDir: string | undefined;
	try {
		const settings = pi.getSettings() as Record<string, unknown> | undefined;
		if (settings && typeof settings.sessionDir === "string" && settings.sessionDir.trim()) {
			settingsSessionDir = settings.sessionDir.trim();
		}
	} catch {
		// Use defaults when settings are unavailable.
	}
	const cwd = safeCwd(ctx);
	const roots = resolveSessionRoots({
		agentDir: agentDir(),
		cwd,
		sessionDir: settingsSessionDir,
		currentSessionFile: safeSessionFile(ctx),
	});
	if (!safeSessionFile(ctx)) {
		try {
			const sessionDir = ctx.sessionManager.getSessionDir();
			if (typeof sessionDir === "string" && sessionDir) roots.push(sessionDir);
		} catch {
			// No session directory available.
		}
	}
	return [...new Set(roots)];
}

function formatSearchHits(hits: SearchHit[], scope: "all" | "cwd"): string {
	if (hits.length === 0) {
		return `No matches found in ${scope === "cwd" ? "this working directory's indexed sessions" : "indexed sessions"}. Try fewer or different words.`;
	}
	const lines = [`Found ${hits.length} match${hits.length === 1 ? "" : "es"} in raw session history:`];
	hits.forEach((hit, index) => {
		const sessionName = hit.sessionName ? `"${hit.sessionName}"` : "(unnamed)";
		lines.push(
			`${index + 1}. [${hit.role}] session ${hit.sessionId} ${sessionName} · cwd ${hit.cwd || "unknown"} · ${hit.ts || "unknown time"}`,
			`   entry ${hit.entryId} · kind ${hit.kind}`,
			`   ${hit.snippet}`,
			`   read: log_read(session="${hit.sessionId}", entryId="${hit.entryId}")`,
		);
	});
	return lines.join("\n");
}

function formatRead(result: ReadResult): string {
	const name = result.sessionName ? `"${result.sessionName}"` : "(unnamed)";
	const lines = [
		`Session ${result.sessionId} ${name} · cwd ${result.cwd || "unknown"} · around entry ${result.requestedEntryId}:`,
	];
	for (const entry of result.entries) {
		const marker = entry.id === result.requestedEntryId ? "→" : " ";
		lines.push(
			"",
			`${marker} ${entry.id} [${entry.type} · ${entry.role}/${entry.kind}] ${entry.timestamp || "unknown time"}`,
			entry.text,
		);
	}
	return lines.join("\n");
}

function formatSessionList(sessions: SessionSummary[]): string {
	if (sessions.length === 0) return "No indexed sessions yet.";
	const lines = ["Indexed raw Pi sessions (newest first):"];
	for (const session of sessions) {
		const name = session.name ? `"${session.name}"` : "(unnamed)";
		lines.push(
			`- ${session.sessionId} ${name} · cwd ${session.cwd || "unknown"} · started ${session.startedAt || "unknown"} · ${session.eventCount} events`,
		);
	}
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	let enabled = false;
	let savedTools: string[] | undefined;
	let index: SessionIndex | null = null;
	let indexPath = "";

	const indexFor = (): SessionIndex => {
		const dbPath = join(agentDir(), "thin", "index.sqlite");
		if (!index || indexPath !== dbPath) {
			index?.close();
			index = new SessionIndex(dbPath);
			indexPath = dbPath;
		}
		return index;
	};

	const syncedIndex = (ctx: ExtensionContext) => {
		const idx = indexFor();
		const roots = getSessionRoots(pi, ctx);
		idx.sync(roots);
		return { idx, roots };
	};

	const setThinStatus = (ctx: ExtensionContext, text: string) => {
		try {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, text);
		} catch {
			// Status is best-effort.
		}
	};

	const clearThinStatus = (ctx: ExtensionContext) => {
		try {
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// Status is best-effort.
		}
	};

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
		try {
			if (ctx.hasUI) ctx.ui.notify(message, level);
		} catch {
			// Notification is best-effort.
		}
	};

	const enableThin = (ctx: ExtensionContext, persist: boolean) => {
		const prior = pi.getActiveTools();
		savedTools = Array.isArray(prior) ? [...prior] : [];
		enabled = true;
		if (persist) {
			pi.appendEntry(THIN_MODE_CUSTOM_TYPE, { enabled: true, savedTools });
		}
		pi.setActiveTools(thinToolNames());
		setThinStatus(ctx, "on");
		notify(ctx, "Thin mode on: bash only + log_search/log_read/log_list + context_status.");
	};

	const disableThin = (ctx: ExtensionContext) => {
		const restore = savedTools && savedTools.length > 0 ? savedTools : [...PI_DEFAULT_TOOLS];
		enabled = false;
		pi.appendEntry(THIN_MODE_CUSTOM_TYPE, { enabled: false, savedTools: restore });
		pi.setActiveTools([...restore]);
		clearThinStatus(ctx);
		notify(ctx, `Thin mode off. Restored tools: ${restore.join(", ")}.`);
	};

	const restoreStateFromBranch = (ctx: ExtensionContext) => {
		let branch: unknown = [];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			branch = [];
		}
		const state = findThinModeState(branch);
		if (state) {
			enabled = state.enabled;
			savedTools = state.savedTools;
		} else {
			enabled = false;
			savedTools = undefined;
		}
	};

	pi.registerFlag(FLAG_NAME, {
		description: "Start with thin mode enabled (bash + raw-session log tools + context meter)",
		type: "boolean",
		default: false,
	});

	pi.registerCommand("thin", {
		description: "Toggle thin mode: /thin [on|off|status]",
		handler: async (args: string, ctx: ExtensionContext) => {
			const action = (args ?? "").trim().toLowerCase();
			if (action === "" || action === "on" || action === "off" || action === "status") {
				if (action === "status") {
					const active = pi.getActiveTools();
					let promptChars = "unknown";
					try {
						const prompt = ctx.getSystemPrompt();
						if (typeof prompt === "string") promptChars = String(prompt.length);
					} catch {
						// Leave promptChars unknown.
					}
					const restore =
						savedTools && savedTools.length > 0 ? savedTools.join(", ") : "(not captured yet)";
					notify(
						ctx,
						[
							`thin mode: ${enabled ? "on" : "off"}`,
							`active tools: ${active.length > 0 ? active.join(", ") : "(none)"}`,
							`thin tools: ${thinToolNames().join(", ")}`,
							`saved tools to restore: ${restore}`,
							`system prompt chars: ${promptChars}${enabled ? " (thin prompt applies on the next run)" : ""}`,
						].join("\n"),
					);
					return;
				}
				if (action === "on" || action === "") {
					if (action === "" && enabled) {
						disableThin(ctx);
						return;
					}
					if (enabled) {
						notify(ctx, "Thin mode is already on.");
						return;
					}
					enableThin(ctx, true);
					return;
				}
				// action === "off"
				if (!enabled) {
					notify(ctx, "Thin mode is already off.");
					return;
				}
				disableThin(ctx);
				return;
			}
			notify(ctx, "Usage: /thin [on|off|status]", "warning");
		},
	});

	pi.registerTool({
		name: "log_search",
		label: "Search Session Log",
		description:
			"Search your raw Pi session history (all indexed sessions, read-only) with full-text search. Returns ranked snippets with session and entry ids; use log_read to read an entry.",
		promptSnippet: "search raw Pi session history",
		parameters: LOG_SEARCH_PARAMS,
		defaultActive: false,
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx: ExtensionContext) {
			const query = typeof params?.query === "string" ? params.query : "";
			if (!query.trim()) throw new Error("log_search requires a non-empty query");
			const scope = params?.scope === "cwd" ? "cwd" : "all";
			const limit = typeof params?.limit === "number" ? params.limit : undefined;
			const role = typeof params?.role === "string" ? params.role : undefined;
			const { idx } = syncedIndex(ctx);
			const hits = idx.search({ query, limit, scope, cwd: safeCwd(ctx), role });
			return {
				content: [{ type: "text" as const, text: formatSearchHits(hits, scope) }],
				details: { hits, query, scope },
			};
		},
	});

	pi.registerTool({
		name: "log_read",
		label: "Read Session Entry",
		description:
			"Read a raw entry and nearby entries from a Pi session log, using the session id and entry id from log_search or log_list.",
		promptSnippet: "read raw session entries by id",
		parameters: LOG_READ_PARAMS,
		defaultActive: false,
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx: ExtensionContext) {
			const session = typeof params?.session === "string" ? params.session.trim() : "";
			const entryId = typeof params?.entryId === "string" ? params.entryId.trim() : "";
			if (!session) throw new Error("log_read requires a session id");
			if (!entryId) throw new Error("log_read requires an entryId");
			const before = typeof params?.before === "number" ? params.before : undefined;
			const after = typeof params?.after === "number" ? params.after : undefined;
			const { idx, roots } = syncedIndex(ctx);
			const result = idx.read({ session, entryId, before, after, roots });
			return {
				content: [{ type: "text" as const, text: formatRead(result) }],
				details: { result },
			};
		},
	});

	pi.registerTool({
		name: "log_list",
		label: "List Session Logs",
		description: "List indexed raw Pi sessions with ids, names, cwd, start time, and event counts.",
		promptSnippet: "list indexed Pi sessions",
		parameters: LOG_LIST_PARAMS,
		defaultActive: false,
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx: ExtensionContext) {
			const limit = typeof params?.limit === "number" ? params.limit : undefined;
			const { idx } = syncedIndex(ctx);
			const sessions = idx.list(limit);
			return {
				content: [{ type: "text" as const, text: formatSessionList(sessions) }],
				details: { sessions },
			};
		},
	});

	pi.registerTool({
		name: "context_status",
		label: "Context Status",
		description:
			"Show current context token usage, window size and percent, cumulative input/output/cache tokens and cost, elapsed time, model, and session id.",
		promptSnippet: "show context size, tokens, cost, and elapsed time",
		parameters: CONTEXT_STATUS_PARAMS,
		defaultActive: false,
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx: ExtensionContext) {
			let usage: Record<string, unknown> | undefined;
			try {
				usage = ctx.getContextUsage() as unknown as Record<string, unknown> | undefined;
			} catch {
				usage = undefined;
			}
			let branch: unknown = [];
			try {
				branch = ctx.sessionManager.getBranch();
			} catch {
				branch = [];
			}
			const totals = summarizeBranch(branch);
			const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null;
			const text = formatContextStatus({
				usage: usage as any,
				totals,
				modelLabel,
				sessionId: safeSessionId(ctx),
				cwd: safeCwd(ctx),
			});
			return {
				content: [{ type: "text" as const, text }],
				details: {
					usage: usage ?? null,
					totals,
					model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null,
					sessionId: safeSessionId(ctx),
					cwd: safeCwd(ctx),
				},
			};
		},
	});

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		restoreStateFromBranch(ctx);
		if (enabled) {
			pi.setActiveTools(thinToolNames());
			setThinStatus(ctx, "on");
			return;
		}
		if (pi.getFlag(FLAG_NAME) === true) {
			enableThin(ctx, true);
			return;
		}
		clearThinStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		index?.close();
		index = null;
		indexPath = "";
	});

	pi.on("before_agent_start", async (event) => {
		if (!enabled) return;
		applyThinPromptOptions(
			event.systemPromptOptions as unknown as Record<string, unknown>,
		);
	});

	pi.on("tool_call", async (event: any, ctx: ExtensionContext) => {
		if (!enabled) return undefined;
		const input = event?.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : null;
		const reasons = evaluateToolGate(event?.toolName, input);
		if (reasons.length === 0) return undefined;
		const detail =
			typeof input?.command === "string"
				? input.command
				: typeof input?.path === "string"
					? input.path
					: "";
		const clipped = detail.length > 1500 ? `${detail.slice(0, 1500)}…` : detail;
		const label = reasons.join(", ");
		if (!ctx.hasUI) {
			return {
				block: true,
				reason: `Thin mode blocked (${label}) because no UI is available for confirmation.`,
			};
		}
		const ok = await ctx.ui.confirm(`Thin mode: confirm ${label}?`, clipped || "(no detail)");
		if (!ok) return { block: true, reason: "Blocked by user" };
		return undefined;
	});

	pi.on("turn_end", async (_event, ctx: ExtensionContext) => {
		if (!enabled) return;
		try {
			const usage = ctx.getContextUsage();
			const percent = usage && typeof usage.percent === "number" ? `${Math.round(usage.percent)}%` : "";
			if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, percent ? `thin ${percent}` : "thin on");
		} catch {
			// Status is best-effort.
		}
	});
}
