/**
 * Advisory permission gate for thin mode.
 *
 * This is pattern matching for ask-first confirmation, not a security sandbox.
 * It complements (does not replace) AGENTS.md rules and OS/container isolation.
 *
 * Without a UI a match is a hard block, so false positives cost real work.
 * Rules therefore run on parsed commands, and quoted text or heredoc bodies
 * count only when something in the command would execute them.
 */
import { parseShell, type ShellSegment } from "./shell-words.ts";

interface CommandRule {
	label: string;
	pattern: RegExp;
}

const DANGEROUS_COMMAND_RULES: CommandRule[] = [
	{
		label: "recursive delete",
		pattern: /(?<![\w-])rm\b[^;&|\n]*(?:\s-[A-Za-z]*[rR][A-Za-z]*\b|\s--recursive\b)/,
	},
	{
		label: "forced delete",
		pattern: /(?<![\w-])rm\b[^;&|\n]*(?:\s-[A-Za-z]*f[A-Za-z]*\b|\s--force\b)/,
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
];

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

	const padded = `/${lower}/`;
	if (padded.includes("/.ssh/") || padded.includes("/.aws/") || padded.includes("/.git/")) return true;
	return false;
}

const REMOTE_SCRIPT_LABEL = "remote script to shell";
const PROTECTED_WRITE_LABEL = "possible write/delete of protected path";
const MAX_NESTING = 4;

const SHELL_RUNNER = /^(?:(?:ba|z|da|k|fi|c|tc)?sh|eval|trap|watch|ssh|su)$/;
const CODE_RUNNER =
	/^(?:(?:python|node|deno|bun|perl|ruby|php|osascript)[\d.]*|psql|mysql|mariadb|sqlite3|sqlcmd|duckdb|clickhouse(?:-client)?|mongosh)$/;
const WRITE_COMMANDS = new Set(["tee", "cp", "mv", "install", "truncate", "shred", "rm", "chmod", "chown"]);

interface Findings {
	labels: Set<string>;
	protectedWrite: boolean;
}

function hasCommand(segment: ShellSegment, pattern: RegExp): boolean {
	return segment.words.some((word) => pattern.test(basenameOf(word)));
}

function runsScriptFile(segment: ShellSegment): boolean {
	const command = segment.words.find((word) => !/^\w+=/.test(word)) ?? "";
	return command === "source" || command === "." || command.startsWith("./") || command.endsWith(".sh");
}

function applyRules(text: string, findings: Findings): void {
	for (const rule of DANGEROUS_COMMAND_RULES) {
		if (rule.pattern.test(text)) findings.labels.add(rule.label);
	}
}

function writesProtectedPath(segment: ShellSegment): boolean {
	if (segment.writeTargets.some(isProtectedPath)) return true;
	const editsInPlace =
		hasCommand(segment, /^(?:g?sed|perl)$/) &&
		segment.words.some((word) => /^-[A-Za-z]*i/.test(word) || word.startsWith("--in-place"));
	if (!editsInPlace && !segment.words.some((word) => WRITE_COMMANDS.has(basenameOf(word)))) return false;
	return segment.words.some((word) => isProtectedPath(word) || isProtectedPath(word.slice(word.lastIndexOf("=") + 1)));
}

/** Fallback for text the splitter cannot follow: match everything, accept false positives. */
function inspectRaw(command: string, findings: Findings): void {
	applyRules(command, findings);
	if (/\b(?:curl|wget)\b[^;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|fi)?sh\b/.test(command)) findings.labels.add(REMOTE_SCRIPT_LABEL);
	const tokens = command.replace(/\d*>+\s*(?:\/dev\/null|&\d)/g, " ").split(/([\s'"=:;|&()<>]+)/);
	const mayWrite = tokens.some((token) => token.includes(">") || WRITE_COMMANDS.has(token) || token === "sed" || token === "perl");
	if (mayWrite && tokens.some(isProtectedPath)) findings.protectedWrite = true;
}

function inspect(command: string, findings: Findings, depth = 0): void {
	const { pipelines, complete } = parseShell(command);
	if (!complete || depth > MAX_NESTING) inspectRaw(command, findings);

	const segments = pipelines.flat();
	const runsSomething = segments.some(
		(segment) => hasCommand(segment, SHELL_RUNNER) || hasCommand(segment, CODE_RUNNER) || runsScriptFile(segment),
	);

	for (const pipeline of pipelines) {
		const feedsShell = pipeline.some((segment) => hasCommand(segment, SHELL_RUNNER));
		const feedsCode = pipeline.some((segment) => hasCommand(segment, CODE_RUNNER));
		const download = pipeline.findIndex((segment) => hasCommand(segment, /^(?:curl|wget)$/));
		if (download >= 0 && pipeline.slice(download + 1).some((segment) => hasCommand(segment, SHELL_RUNNER))) {
			findings.labels.add(REMOTE_SCRIPT_LABEL);
		}

		for (const segment of pipeline) {
			applyRules(segment.words.map((word) => (/\s/.test(word) ? "QUOTED" : word)).join(" "), findings);
			if (writesProtectedPath(segment)) findings.protectedWrite = true;

			const quoted = segment.words.filter((word) => /\s/.test(word));
			if (feedsShell && depth <= MAX_NESTING) {
				for (const text of [...quoted, ...segment.heredocs]) inspect(text, findings, depth + 1);
			}
			if (feedsCode) for (const text of quoted) applyRules(text, findings);
			// `cat > x.sh <<EOF … EOF` then `./x.sh` runs the body from a later command.
			if (runsSomething) for (const body of segment.heredocs) applyRules(body, findings);
		}
	}
}

function inspectCommand(command: string): Findings {
	const findings: Findings = { labels: new Set(), protectedWrite: false };
	if (typeof command === "string" && command.trim()) inspect(command, findings);
	return findings;
}

/** Return all destructive-command labels matched by a bash command. */
export function matchDangerousCommand(command: string): string[] {
	return [...inspectCommand(command).labels];
}

/** Return a label when a bash command appears to write or delete a protected path. */
export function matchProtectedCommand(command: string): string[] {
	return inspectCommand(command).protectedWrite ? [PROTECTED_WRITE_LABEL] : [];
}

/**
 * Evaluate the thin-mode gate for a tool call. Returns user-facing reason
 * labels; an empty array means the call may proceed without confirmation.
 */
export function evaluateToolGate(toolName: string, input: Record<string, unknown> | null | undefined): string[] {
	if (!input) return [];
	if (toolName === "bash" && typeof input.command === "string") {
		const { labels, protectedWrite } = inspectCommand(input.command);
		return protectedWrite ? [...labels, PROTECTED_WRITE_LABEL] : [...labels];
	}
	if ((toolName === "write" || toolName === "edit") && typeof input.path === "string") {
		return isProtectedPath(input.path) ? ["protected path"] : [];
	}
	return [];
}
