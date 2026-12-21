/**
 * Thin-mode prompt and state helpers (pure; no Pi runtime imports).
 */

export const THIN_TOOL_NAMES = [
	"bash",
	"log_search",
	"log_read",
	"log_list",
	"context_status",
] as const;

export const PI_DEFAULT_TOOLS = ["read", "bash", "edit", "write"] as const;

export const THIN_MODE_CUSTOM_TYPE = "pi-thin-mode";

export interface ThinModeState {
	enabled: boolean;
	savedTools?: string[];
}

const TOOL_FALLBACK_SNIPPETS: Record<string, string> = {
	bash: "run shell commands",
	log_search: "search raw session history",
	log_read: "read raw session entries",
	log_list: "list indexed sessions",
	context_status: "see context usage, tokens, cost, and elapsed time",
	read: "read a file",
	edit: "edit a file",
	write: "write a file",
};

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Latest pi-thin-mode custom entry on the branch, or null. */
export function findThinModeState(entries: unknown): ThinModeState | null {
	if (!Array.isArray(entries)) return null;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = asRecord(entries[i]);
		if (!entry || entry.type !== "custom" || entry.customType !== THIN_MODE_CUSTOM_TYPE) continue;
		const data = asRecord(entry.data);
		if (!data) return { enabled: false };
		const savedTools = Array.isArray(data.savedTools)
			? data.savedTools.filter((name): name is string => typeof name === "string")
			: undefined;
		return { enabled: data.enabled === true, savedTools };
	}
	return null;
}

/** Short, descriptive prompt (plus a generated tool list) for thin mode. */
export function buildThinPrompt(
	selectedTools: string[] = [],
	toolSnippets: Record<string, string> = {},
): string {
	const tools = Array.isArray(selectedTools) ? selectedTools.filter((name) => typeof name === "string") : [];
	const snippets = asRecord(toolSnippets) ?? {};
	const lines = tools.map((name) => {
		const raw = snippets[name];
		const snippet = typeof raw === "string" && raw.trim() ? raw.trim() : (TOOL_FALLBACK_SNIPPETS[name] ?? "tool");
		return `- ${name}: ${snippet}`;
	});

	return [
		"You are a coding agent. You run in a minimal framework: one loop that sends this conversation to you, runs the tools you call, and appends their results. Nothing else is decided for you. How you approach the task is yours to manage. Complete it as efficiently and accurately as you can.",
		"",
		"Your tools:",
		...(lines.length > 0 ? lines : ["- (none)"]),
		"",
		"Your raw session history is stored in a local log. Use log_search to find earlier context and log_read to read the surrounding entries. Call context_status to see current context size, cumulative token and cost totals, and elapsed time.",
		"",
		"When the task is done, reply without calling a tool: say what you produced and where.",
	].join("\n");
}

/**
 * Replace the default Pi prompt with the thin prompt and drop skills from
 * the prompt, custom sections, and vendor tool/prompt guidelines.
 * Project context (AGENTS.md), skills as slash commands, model, and cwd are
 * left to Pi; only the described prompt inputs are changed.
 */
export function applyThinPromptOptions(options: Record<string, unknown>): Record<string, unknown> {
	const hidden = new Set(
		Array.isArray(options.hiddenTools) ? options.hiddenTools.filter((n): n is string => typeof n === "string") : [],
	);
	const selectedTools = Array.isArray(options.selectedTools)
		? options.selectedTools.filter((n): n is string => typeof n === "string" && !hidden.has(n))
		: [];
	const toolSnippets = (asRecord(options.toolSnippets) ?? {}) as Record<string, string>;
	options.customPrompt = buildThinPrompt(selectedTools, toolSnippets);
	options.skills = [];
	options.toolGuidelines = {};
	options.promptGuidelines = [];
	options.sections = {};
	return options;
}
