/**
 * Thin mode's own context limit.
 *
 * Pi compacts near the model's full window and has no absolute cap, and its
 * setting would also apply outside thin mode. So thin mode adds a compaction
 * between turns once the context passes the limit. It uses Pi's own cut-point
 * and summary code; ctx.compact() is no use here because it aborts the run.
 */
import type { CompactionEntryDraft, ExtensionContext, ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

export const DEFAULT_CONTEXT_LIMIT = 400_000;
/** Same amount of recent conversation as Pi keeps by default. */
const KEEP_RECENT_TOKENS = 20_000;
/** Added to each summary, so the model knows the rest is not gone. */
export const LOG_NOTE =
	'The messages behind this summary are still in the session log. For exact details, use log_search with scope "session".';

export type Host = Pick<typeof import("@earendil-works/pi-coding-agent"), "findCutPoint" | "generateSummaryWithUsage">;

/** Loaded on use, so the module also runs under plain Node in tests. */
const loadHost = (): Promise<Host> => import("@earendil-works/pi-coding-agent");

/** Parse `400000` or `400k`; null when it is not a positive token count. */
export function parseTokenLimit(value: unknown): number | null {
	const match = /^(\d+)(k?)$/i.exec(String(value ?? "").trim());
	const tokens = match ? Number(match[1]) * (match[2] ? 1_000 : 1) : 0;
	return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}

/** Summarize everything but the recent messages. Null when there is nothing older to summarize. */
export async function buildCompaction(
	ctx: ExtensionContext,
	contextEntries: ProjectedSessionEntry[],
	host?: Host,
): Promise<CompactionEntryDraft | null> {
	const model = ctx.model;
	if (!model) return null;
	const { findCutPoint, generateSummaryWithUsage } = host ?? (await loadHost());

	const branch: SessionEntry[] = ctx.sessionManager.getBranch();
	const previousIndex = branch.findLastIndex((entry) => entry.type === "compaction");
	const previous = branch[previousIndex];
	const previousSummary = previous?.type === "compaction" ? previous.summary.replace(LOG_NOTE, "").trim() : undefined;
	const firstKept = previous?.type === "compaction" ? branch.findIndex((entry) => entry.id === previous.firstKeptEntryId) : 0;
	const start = firstKept >= 0 ? firstKept : previousIndex + 1;

	const cut = findCutPoint(branch, start, branch.length, KEEP_RECENT_TOKENS).firstKeptEntryIndex;
	const olderIds = new Set(branch.slice(start, cut).map((entry) => entry.id));
	const older = contextEntries
		.filter(({ sourceEntry }) => olderIds.has(sourceEntry.id) && sourceEntry.type !== "compaction")
		.flatMap((entry) => entry.messages)
		.filter((message) => (message.role as string) !== "system");
	if (older.length === 0) return null;

	const { text, usage } = await generateSummaryWithUsage(
		older,
		model,
		0,
		undefined,
		undefined,
		ctx.signal,
		undefined,
		previousSummary,
		ctx.thinkingLevel,
		// The registry resolves credentials, including for providers added by extensions.
		(requestModel, context, options) => ctx.modelRegistry.streamSimple(requestModel, context, options),
	);
	if (!text.trim()) throw new Error("the summary was empty");
	return { type: "compaction", summary: `${text.trim()}\n\n${LOG_NOTE}`, firstKeptEntryId: branch[cut].id, usage };
}
