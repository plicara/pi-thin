/**
 * pi-thin — a thin, memory-literate Pi extension.
 *
 * - /thin on|off|status (and --thin) toggles a bash-only thin harness with a
 *   short, descriptive prompt (no Pi docs/rules/skill descriptions).
 * - All-session raw-log search tools backed by disposable SQLite FTS5.
 * - context_status meter.
 * - Compaction at 400k tokens while thin mode is on.
 * - Ask-first gate for destructive bash commands and protected paths.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	SessionIndex,
	isDamagedIndex,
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
	type ThinModeState,
} from "./thin-mode.ts";
import { DEFAULT_CONTEXT_LIMIT, buildCompaction, parseTokenLimit, type Host } from "./context-cap.ts";
import { formatNow, formatWhen } from "./dates.ts";
import { evaluateToolGate } from "./safety.ts";
import { formatContextStatus, formatInt, summarizeBranch } from "./context-meter.ts";

const FLAG_NAME = "thin";
const LIMIT_FLAG_NAME = "thin-context";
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
			enum: ["all", "cwd", "session"],
			description:
				"all: every Pi session (default). cwd: sessions in this working directory. session: only this conversation, including parts compacted out of your context",
		},
		since: { type: "string", description: "Only entries on or after this local date, YYYY-MM-DD" },
		until: { type: "string", description: "Only entries on or before this local date, YYYY-MM-DD" },
		sort: {
			type: "string",
			enum: ["relevance", "oldest", "newest"],
			description: "Order of hits (default relevance). oldest shows when something first came up",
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
		offset: {
			type: "integer",
			minimum: 0,
			description: "Character offset into the entry, to continue one that was cut short",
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

/**
 * Entries of this session the model can already see. Without this the user's
 * own question matches every word of a query and hides the older answers.
 * Entries that compaction dropped from context stay searchable.
 */
function entriesInContext(ctx: ExtensionContext): { sessionId: string; entryIds: string[] } | undefined {
	const sessionId = safeSessionId(ctx);
	if (!sessionId) return undefined;
	try {
		const branch = ctx.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		const compaction = branch.findLastIndex((entry) => entry.type === "compaction");
		const firstKept = branch.findIndex((entry) => entry.id === branch[compaction]?.firstKeptEntryId);
		const start = compaction < 0 ? 0 : firstKept >= 0 ? firstKept : compaction;
		return { sessionId, entryIds: branch.slice(start).map((entry) => String(entry.id)) };
	} catch {
		return undefined;
	}
}

function getSessionRoots(pi: ExtensionAPI, ctx: ExtensionContext): string[] {
	let settingsSessionDir: string | undefined;
	let extraDirs: string[] = [];
	try {
		const settings = pi.getSettings() as Record<string, unknown> | undefined;
		if (settings && typeof settings.sessionDir === "string" && settings.sessionDir.trim()) {
			settingsSessionDir = settings.sessionDir.trim();
		}
		const extra = (settings?.thin as { extraSessionDirs?: unknown } | undefined)?.extraSessionDirs;
		if (Array.isArray(extra)) extraDirs = extra.filter((dir): dir is string => typeof dir === "string" && dir.trim() !== "");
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
	roots.push(...extraDirs.map((dir) => resolve(agentDir(), expandHome(dir.trim()))));
	return [...new Set(roots)];
}

type SearchScope = "all" | "cwd" | "session";

const thisSession = (sessionId: string, current: string | null) => (sessionId === current ? " (THIS conversation)" : "");

function formatSearchHits(hits: SearchHit[], scope: SearchScope, current: string | null): string {
	if (hits.length === 0) {
		const where = {
			all: "indexed sessions",
			cwd: "this working directory's indexed sessions",
			session: "the parts of this conversation that are no longer in your context",
		}[scope];
		return `No matches found in ${where}. Now: ${formatNow()}. Try fewer or different words${scope === "all" ? "" : ', or scope "all"'}, and check any dates.`;
	}
	const lines = [
		`Found ${hits.length} match${hits.length === 1 ? "" : "es"} in raw session history. Now: ${formatNow()}.`,
	];
	hits.forEach((hit, index) => {
		const sessionName = hit.sessionName ? `"${hit.sessionName}"` : "(unnamed)";
		if (hit.partial && !hits[index - 1]?.partial) lines.push("Partial matches, with only some of the words:");
		lines.push(
			`${index + 1}. [${hit.role}] ${formatWhen(hit.ts)} · session ${hit.sessionId}${thisSession(hit.sessionId, current)} ${sessionName} · cwd ${hit.cwd || "unknown"}`,
			`   entry ${hit.entryId} · kind ${hit.kind}`,
			`   ${hit.snippet}`,
			`   read: log_read(session="${hit.sessionId}", entryId="${hit.entryId}"${hit.offset > 0 ? `, offset=${hit.offset}` : ""})`,
		);
	});
	return lines.join("\n");
}

function formatRead(result: ReadResult, current: string | null): string {
	const name = result.sessionName ? `"${result.sessionName}"` : "(unnamed)";
	const lines = [
		`Session ${result.sessionId}${thisSession(result.sessionId, current)} ${name} · cwd ${result.cwd || "unknown"} · around entry ${result.requestedEntryId}:`,
	];
	for (const entry of result.entries) {
		const marker = entry.id === result.requestedEntryId ? "→" : " ";
		lines.push(
			"",
			`${marker} ${entry.id} [${entry.type} · ${entry.role}/${entry.kind}] ${formatWhen(entry.timestamp)}`,
			entry.text,
		);
		if (entry.nextOffset !== null) {
			lines.push(
				`…[chars ${entry.offset}-${entry.nextOffset} of ${entry.totalChars}; continue: log_read(session="${result.sessionId}", entryId="${entry.id}", offset=${entry.nextOffset})]`,
			);
		}
	}
	return lines.join("\n");
}

function formatSessionList(sessions: SessionSummary[], current: string | null): string {
	if (sessions.length === 0) return "No indexed sessions yet.";
	const lines = [`Indexed raw Pi sessions (newest first). Now: ${formatNow()}.`];
	for (const session of sessions) {
		const name = session.name ? `"${session.name}"` : "(unnamed)";
		lines.push(
			`- ${session.sessionId}${thisSession(session.sessionId, current)} ${name} · cwd ${session.cwd || "unknown"} · started ${formatWhen(session.startedAt)} · ${session.eventCount} events`,
		);
	}
	return lines.join("\n");
}

export interface ThinOptions {
	/** Start sessions in thin mode unless it was turned off in that session. For the standalone command. */
	thinByDefault?: boolean;
	/** Pi's summary functions, when the caller has already loaded Pi. */
	host?: Host;
}

export default function (pi: ExtensionAPI, { thinByDefault = false, host }: ThinOptions = {}) {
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

	/** Run a query on an up-to-date index. A damaged index is thrown away and rebuilt once. */
	const queryIndex = <T>(ctx: ExtensionContext, query: (idx: SessionIndex, roots: string[]) => T): T => {
		const idx = indexFor();
		const roots = getSessionRoots(pi, ctx);
		const attempt = () => {
			idx.sync(roots);
			return query(idx, roots);
		};
		try {
			return attempt();
		} catch (error) {
			if (!isDamagedIndex(error)) throw error;
			idx.reset();
			return attempt();
		}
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
		setThinStatus(ctx, "thin on");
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

	/**
	 * Take thin state from the active branch and make tools and status match it.
	 * Pi restores the loadout of the branch's last run, which can disagree: thin
	 * mode may have been toggled after that run, or before any run recorded one.
	 */
	const syncStateFromBranch = (ctx: ExtensionContext): ThinModeState | null => {
		let branch: unknown = [];
		try {
			branch = ctx.sessionManager.getBranch();
		} catch {
			branch = [];
		}
		const state = findThinModeState(branch);
		const previouslySaved = savedTools;
		enabled = state?.enabled ?? false;
		savedTools = state?.savedTools;
		if (enabled) {
			pi.setActiveTools(thinToolNames());
			setThinStatus(ctx, "thin on");
			return state;
		}
		clearThinStatus(ctx);
		const active = pi.getActiveTools();
		const hasThinLoadout = active.length === THIN_TOOL_NAMES.length && THIN_TOOL_NAMES.every((name) => active.includes(name));
		if (hasThinLoadout) {
			const restore = [savedTools, previouslySaved].find((tools) => tools && tools.length > 0);
			pi.setActiveTools([...(restore ?? PI_DEFAULT_TOOLS)]);
		}
		return state;
	};

	pi.registerFlag(FLAG_NAME, {
		description: "Start with thin mode enabled (bash + raw-session log tools + context meter)",
		type: "boolean",
		default: false,
	});

	pi.registerFlag(LIMIT_FLAG_NAME, {
		description: "Thin mode: compact when the context passes this many tokens (default 400k)",
		type: "string",
	});

	const contextLimit = (): number => parseTokenLimit(pi.getFlag(LIMIT_FLAG_NAME)) ?? DEFAULT_CONTEXT_LIMIT;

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
			"Search your raw Pi session history (all indexed sessions, read-only) with full-text search. Leaves out what is already in your context. Hits show their date and whether they come from this conversation; similar sessions can hold different values, so for something said earlier here use scope \"session\". Returns ranked snippets with session and entry ids; use log_read to read an entry.",
		promptSnippet: "search raw Pi session history",
		parameters: LOG_SEARCH_PARAMS,
		defaultActive: false,
		async execute(_toolCallId, params: any, _signal, _onUpdate, ctx: ExtensionContext) {
			const query = typeof params?.query === "string" ? params.query : "";
			if (!query.trim()) throw new Error("log_search requires a non-empty query");
			const scope: SearchScope = params?.scope === "cwd" || params?.scope === "session" ? params.scope : "all";
			const sort = params?.sort === "oldest" || params?.sort === "newest" ? params.sort : "relevance";
			const since = typeof params?.since === "string" ? params.since : undefined;
			const until = typeof params?.until === "string" ? params.until : undefined;
			const current = safeSessionId(ctx);
			const limit = typeof params?.limit === "number" ? params.limit : undefined;
			const role = typeof params?.role === "string" ? params.role : undefined;
			const hits = queryIndex(ctx, (idx) =>
				idx.search({
					query,
					limit,
					scope,
					cwd: safeCwd(ctx),
					sessionId: current ?? undefined,
					role,
					since,
					until,
					sort,
					exclude: entriesInContext(ctx),
				}),
			);
			return {
				content: [{ type: "text" as const, text: formatSearchHits(hits, scope, current) }],
				details: { hits, query, scope },
			};
		},
	});

	pi.registerTool({
		name: "log_read",
		label: "Read Session Entry",
		description:
			"Read a raw entry and nearby entries from a Pi session log, using the session id and entry id from log_search or log_list. Output is limited to about 50 KB; long entries say how to continue with offset.",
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
			const offset = typeof params?.offset === "number" ? params.offset : undefined;
			const result = queryIndex(ctx, (idx, roots) => idx.read({ session, entryId, before, after, offset, roots }));
			return {
				content: [{ type: "text" as const, text: formatRead(result, safeSessionId(ctx)) }],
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
			const sessions = queryIndex(ctx, (idx) => idx.list(limit));
			return {
				content: [{ type: "text" as const, text: formatSessionList(sessions, safeSessionId(ctx)) }],
				details: { sessions },
			};
		},
	});

	pi.registerTool({
		name: "context_status",
		label: "Context Status",
		description:
			"Show the current date and time, context token usage, window size and percent, cumulative input/output/cache tokens and cost, elapsed time, model, and session id.",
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
			const text = `Now: ${formatNow()}\n${formatContextStatus({
				usage: usage as any,
				totals,
				modelLabel,
				sessionId: safeSessionId(ctx),
				cwd: safeCwd(ctx),
			})}${enabled ? `\nOlder messages are summarized above ${formatInt(contextLimit())} tokens; the log keeps them.` : ""}`;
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
		const state = syncStateFromBranch(ctx);
		if (!enabled && (pi.getFlag(FLAG_NAME) === true || (thinByDefault && !state))) enableThin(ctx, true);
		const limit = pi.getFlag(LIMIT_FLAG_NAME);
		if (limit !== undefined && parseTokenLimit(limit) === null) {
			notify(ctx, `--${LIMIT_FLAG_NAME} must be a token count like 400000 or 400k; using ${formatInt(DEFAULT_CONTEXT_LIMIT)}.`, "warning");
		}
	});

	pi.on("session_tree", async (_event, ctx: ExtensionContext) => {
		const state = syncStateFromBranch(ctx);
		if (thinByDefault && !state) enableThin(ctx, false);
	});

	pi.on("session_shutdown", async () => {
		index?.close();
		index = null;
		indexPath = "";
	});

	pi.on("before_agent_start", async (event) => {
		if (!enabled) return;
		const options = event.systemPromptOptions as unknown as Record<string, unknown>;
		// Other packages activate their tools after session_start, some before every
		// run. Take them out again, and remember them for /thin off.
		const extras = pi.getActiveTools().filter((name) => !thinToolNames().includes(name));
		if (extras.length > 0) {
			savedTools = [...new Set([...(savedTools ?? PI_DEFAULT_TOOLS), ...extras])];
			pi.setActiveTools(thinToolNames());
		}
		options.selectedTools = pi.getActiveTools();
		applyThinPromptOptions(options);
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

	pi.on("turn_end", async (event, ctx: ExtensionContext) => {
		if (!enabled) return undefined;
		let tokens: number | null = null;
		try {
			tokens = ctx.getContextUsage()?.tokens ?? null;
		} catch {
			// Unknown usage: leave the context alone.
		}
		const limit = contextLimit();
		setThinStatus(ctx, tokens === null ? "thin on" : `thin ${Math.round(tokens / 1000)}k/${Math.round(limit / 1000)}k`);
		if (tokens === null || tokens <= limit || event.outcome !== "completed") return undefined;
		if (event.entries.some((entry) => entry.type === "compaction")) return undefined;

		setThinStatus(ctx, "thin compacting…");
		try {
			const compaction = await buildCompaction(ctx, event.context.contextEntries, host);
			if (!compaction) return undefined;
			notify(ctx, `Thin mode summarized older messages at ${formatInt(tokens)} tokens. The full text stays searchable.`);
			return { entries: [...event.entries, compaction] };
		} catch (error) {
			// Not fatal: the next turn tries again, and Pi still compacts near the full window.
			if (!ctx.signal?.aborted) notify(ctx, `Thin mode could not compact: ${(error as Error).message}`, "warning");
			return undefined;
		} finally {
			setThinStatus(ctx, "thin on");
		}
	});
}
