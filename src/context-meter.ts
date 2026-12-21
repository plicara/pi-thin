/**
 * Pure helpers for the pi-thin context meter tool.
 */

export interface BranchTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costUsd: number;
	assistantMessages: number;
	firstTimestampMs: number | null;
}

interface UsageLike {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: unknown;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function addUsage(totals: BranchTotals, usage: unknown): void {
	if (!usage || typeof usage !== "object") return;
	const u = usage as UsageLike;
	totals.input += finiteNumber(u.input) ?? 0;
	totals.output += finiteNumber(u.output) ?? 0;
	totals.cacheRead += finiteNumber(u.cacheRead) ?? 0;
	totals.cacheWrite += finiteNumber(u.cacheWrite) ?? 0;
	const cost = u.cost && typeof u.cost === "object" ? (u.cost as Record<string, unknown>) : null;
	totals.costUsd += (cost ? finiteNumber(cost.total) : null) ?? 0;
}

/** Sum token/cost usage across the active branch entries. */
export function summarizeBranch(entries: unknown): BranchTotals {
	const totals: BranchTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		costUsd: 0,
		assistantMessages: 0,
		firstTimestampMs: null,
	};
	if (!Array.isArray(entries)) return totals;

	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (typeof entry.timestamp === "string") {
			const ts = Date.parse(entry.timestamp);
			if (Number.isFinite(ts) && (totals.firstTimestampMs === null || ts < totals.firstTimestampMs)) {
				totals.firstTimestampMs = ts;
			}
		}
		if (entry.type === "message") {
			const message = entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : null;
			if (message && message.role === "assistant") {
				totals.assistantMessages += 1;
				if ("usage" in message) addUsage(totals, message.usage);
			}
		} else if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "usage") {
			if ("usage" in entry) addUsage(totals, entry.usage);
		}
	}
	return totals;
}

export function formatInt(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.round(ms / 1000));
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
	if (minutes > 0) return `${minutes}m ${seconds}s`;
	return `${seconds}s`;
}

export interface ContextUsageLike {
	tokens?: number | null;
	contextWindow?: number;
	percent?: number | null;
}

/** Human- and model-readable context meter text. */
export function formatContextStatus(args: {
	usage: ContextUsageLike | undefined | null;
	totals: BranchTotals;
	modelLabel: string | null;
	sessionId: string | null;
	cwd: string;
	nowMs?: number;
}): string {
	const { usage, totals } = args;
	const nowMs = args.nowMs ?? Date.now();
	const windowTokens = finiteNumber(usage?.contextWindow) ?? 0;
	const tokens = finiteNumber(usage?.tokens);
	const percent = finiteNumber(usage?.percent);
	const contextLine =
		tokens === null
			? `Context: tokens unknown / ${formatInt(windowTokens)} window`
			: `Context: ${formatInt(tokens)} / ${formatInt(windowTokens)} tokens${percent === null ? "" : ` (${percent.toFixed(1)}%)`}`;
	const elapsed =
		totals.firstTimestampMs === null ? "unknown" : formatDuration(nowMs - totals.firstTimestampMs);
	const lines = [
		contextLine,
		`Session totals: input ${formatInt(totals.input)} · output ${formatInt(totals.output)} · cache read ${formatInt(totals.cacheRead)} · cache write ${formatInt(totals.cacheWrite)} · cost $${totals.costUsd.toFixed(4)}`,
		`Assistant messages: ${formatInt(totals.assistantMessages)} · elapsed: ${elapsed}`,
		`Model: ${args.modelLabel ?? "unknown"} · session: ${args.sessionId ?? "unknown"}`,
		`CWD: ${args.cwd}`,
	];
	return lines.join("\n");
}
