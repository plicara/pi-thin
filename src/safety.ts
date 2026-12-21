/**
 * Advisory permission gate for thin mode.
 *
 * This is pattern matching for ask-first confirmation, not a security sandbox.
 * It complements (does not replace) AGENTS.md rules and OS/container isolation.
 */

interface CommandRule {
	label: string;
	pattern: RegExp;
}

const DANGEROUS_COMMAND_RULES: CommandRule[] = [
	{
		label: "recursive delete",
		pattern: /\brm\b[^;&|\n]*(?:\s-[A-Za-z]*[rR][A-Za-z]*\b|\s--recursive\b)/,
	},
	{
		label: "forced delete",
		pattern: /\brm\b[^;&|\n]*(?:\s-[A-Za-z]*f[A-Za-z]*\b|\s--force\b)/,
	},
	{
		label: "find -delete",
		pattern: /\bfind\b[^;&|\n]*\s-delete\b/,
	},
	{ label: "sudo", pattern: /\bsudo\b/ },
	{
		label: "git reset --hard",
		pattern: /\bgit\b[^;&|\n]*\breset\b[^;&|\n]*--hard\b/,
	},
	{
		label: "git force push",
		pattern: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(?:--force(?:-with-lease)?\b|\s-[A-Za-z]*f[A-Za-z]*\b)/,
	},
	{
		label: "git clean force",
		pattern: /\bgit\b[^;&|\n]*\bclean\b[^;&|\n]*(?:\s-[A-Za-z]*f[A-Za-z]*\b|--force\b)/,
	},
	{
		label: "git discard working changes",
		pattern: /\bgit\b[^;&|\n]*\b(?:checkout|restore)\b[^;&|\n]*(?:\s--\s+\.|\s\.)(?:\s|$|[;&|])/,
	},
	{
		label: "chmod/chown 777",
		pattern: /\b(?:chmod|chown)\b[^;&|\n]*\b777\b/,
	},
	{ label: "dd to device", pattern: /\bdd\b[^;&|\n]*\bof=\/dev\// },
	{ label: "mkfs", pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/ },
	{
		label: "drop/truncate database object",
		pattern: /\b(?:drop|truncate)\s+(?:database|schema|table)\b/i,
	},
	{
		label: "remote script to shell",
		pattern: /\b(?:curl|wget)\b[^;&|\n]*\|\s*(?:sh|bash|zsh|fish)\b/,
	},
];

/** Return all destructive-command labels matched by a bash command. */
export function matchDangerousCommand(command: string): string[] {
	if (typeof command !== "string" || !command.trim()) return [];
	const matches: string[] = [];
	for (const rule of DANGEROUS_COMMAND_RULES) {
		if (rule.pattern.test(command)) matches.push(rule.label);
	}
	return matches;
}

const PROTECTED_BASENAMES = new Set([
	".env",
	"credentials.json",
	"secrets.json",
	"secret.json",
	"auth.json",
	"id_rsa",
	"id_ed25519",
	".netrc",
]);

const PROTECTED_ENV_TEMPLATE_SUFFIXES = new Set(["example", "sample", "template", "dist"]);

function normalizePathForMatch(inputPath: string): string {
	return inputPath.trim().replace(/^@/, "").replace(/\\/g, "/");
}

function basenameOf(normalizedPath: string): string {
	const trimmed = normalizedPath.replace(/\/+$/, "");
	const parts = trimmed.split("/");
	return parts[parts.length - 1] ?? trimmed;
}

/** True for common credential, key, git, and other protected-path targets. */
export function isProtectedPath(inputPath: string): boolean {
	if (typeof inputPath !== "string" || !inputPath.trim()) return false;
	const normalized = normalizePathForMatch(inputPath);
	const lower = normalized.toLowerCase();
	const base = basenameOf(lower);

	if (base === ".env") return true;
	if (base.startsWith(".env.")) {
		const suffix = base.slice(".env.".length);
		if (!PROTECTED_ENV_TEMPLATE_SUFFIXES.has(suffix)) return true;
	}
	if (PROTECTED_BASENAMES.has(base)) return true;
	if (/\.(?:pem|key|p12|pfx)$/.test(base)) return true;

	const padded = `/${lower}`;
	if (padded.includes("/.ssh/") || padded.includes("/.aws/") || padded.includes("/.git/")) return true;
	return false;
}

const COMMAND_WRITE_OPERATION =
	/(?:>>?|\btee\b|\b(?:cp|mv|install|truncate|shred)\b|\brm\b|\bsed\b[^;&|\n]*\s-i\b|\bperl\b[^;&|\n]*\s-i\b|\bchmod\b|\bchown\b)/i;

const COMMAND_PROTECTED_TOKEN =
	/(?:^|[\s'"=:/])(?:\.env(?:\.[A-Za-z0-9_-]+)?|credentials\.json|secrets?\.json|auth\.json|id_rsa|id_ed25519|\.netrc|[^\s'"]*\.(?:pem|key|p12|pfx)|\.ssh(?:\/|\b)|\.git(?:\/|\b)|\.aws(?:\/|\b))/i;

/** Conservative bash check for possible writes/deletes touching protected paths. */
export function matchProtectedCommand(command: string): string[] {
	if (typeof command !== "string" || !command.trim()) return [];
	if (!COMMAND_WRITE_OPERATION.test(command)) return [];
	if (!COMMAND_PROTECTED_TOKEN.test(command)) return [];
	return ["possible write/delete of protected path"];
}

/**
 * Evaluate the thin-mode gate for a tool call. Returns user-facing reason
 * labels; an empty array means the call may proceed without confirmation.
 */
export function evaluateToolGate(toolName: string, input: Record<string, unknown> | null | undefined): string[] {
	if (!input) return [];
	if (toolName === "bash" && typeof input.command === "string") {
		return [...matchDangerousCommand(input.command), ...matchProtectedCommand(input.command)];
	}
	if ((toolName === "write" || toolName === "edit") && typeof input.path === "string") {
		return isProtectedPath(input.path) ? ["protected path"] : [];
	}
	return [];
}
