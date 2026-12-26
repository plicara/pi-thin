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
const REMOTE_CODE_LABEL = "remote script to interpreter";
const PROTECTED_WRITE_LABEL = "possible write/delete of protected path";
const MAX_NESTING = 4;

const SHELL_RUNNER = /^(?:(?:ba|z|da|k|fi|c|tc)?sh|eval|trap|watch|ssh|su)$/;
const CODE_RUNNER =
	/^(?:(?:python|node|deno|bun|perl|ruby|php|osascript)[\d.]*|psql|mysql|mariadb|sqlite3|sqlcmd|duckdb|clickhouse(?:-client)?|mongosh)$/;
/** Shells and builtins that treat every argument as code. */
const ARGUMENT_RUNNER = /^(?:eval|trap|watch|ssh|su)$/;
/**
 * Interpreters that run a program given on stdin. `value` matches options whose
 * next word is their value; `code` matches options that say what to run instead.
 */
const SCRIPT_RUNNERS: Array<{ name: RegExp; value: RegExp; code: RegExp }> = [
	{ name: /^python[\d.]*$/, value: /^(?:-\w*[WX]|--check-hash-based-pycs)$/, code: /^-(?![WX])\w*[cm]/ },
	{
		name: /^(?:node|deno|bun)[\d.]*$/,
		value: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|input-type))$/,
		code: /^(?:-\w*[ep]|--(?:eval|print|check|test|run)(?![\w-]))/,
	},
	{ name: /^perl[\d.]*$/, value: /^-I$/, code: /^-(?![IMm])\w*[eE]/ },
	{ name: /^ruby[\d.]*$/, value: /^-[CEIr]$/, code: /^-(?![CEIr])\w*e/ },
	{ name: /^php[\d.]*$/, value: /^-[cdz]$/, code: /^-[rRBFf]/ },
];
/** `bash -o pipefail -c CODE`: the code is the first word that is not an option, so `-c` needs no rule. */
const SHELL_OPTIONS = { value: /^(?:[-+]\w*[oO]|--(?:rcfile|init-file))$/, code: /^(?!)/ };
/** Commands that start another command, so `sudo python3` runs Python but `tar -C node` does not run Node. */
const LAUNCHERS = new Set([
	"sudo", "doas", "su", "env", "exec", "command", "nice", "ionice", "nohup", "setsid", "stdbuf", "timeout", "xargs",
	"chroot", "ssh", "docker", "podman", "kubectl", "nix", "uv", "poetry", "pipenv", "conda", "mise", "npx", "bunx",
]);
const DOWNLOADER = /^(?:curl|wget)$/;
/** Commands that only search or print their arguments, so `grep sudo` is not a use of sudo. */
const TEXT_COMMANDS = new Set([
	"grep", "egrep", "fgrep", "rg", "ag", "ack", "echo", "printf", "cat", "head", "tail", "wc", "ls",
	"man", "whatis", "apropos", "which", "whereis", "type", "hash",
]);
/** Options and variables that make a text command run a program. */
const COMMAND_OPTIONS = new Map<string, RegExp>([
	["rg", /^--(?:pre|hostname-bin)(?:=|$)/],
	["ag", /^--pager(?:=|$)/],
	["ack", /^--pager(?:=|$)/],
	["man", /^(?:-P|-H(?=.)|--pager(?:=|$)|--html=|(?:MAN)?PAGER=)/],
]);
const SHELL_KEYWORDS = new Set(["if", "elif", "while", "until", "then", "else", "do", "!", "{", "time"]);
/** Commands that run what is piped into them, besides shells and interpreters. */
const JOB_RUNNER = /^(?:at|batch|crontab|parallel)$/;
const WRITE_COMMANDS = new Set(["tee", "cp", "mv", "install", "truncate", "shred", "rm", "chmod", "chown"]);

interface Findings {
	labels: Set<string>;
	protectedWrite: boolean;
}

function hasCommand(segment: ShellSegment, pattern: RegExp): boolean {
	return segment.words.some((word) => pattern.test(basenameOf(word)));
}

/** Position of the command itself, after keywords and `NAME=value` prefixes; -1 if there is none. */
function commandIndex(segment: ShellSegment): number {
	const at = segment.words.findIndex((word) => !/^\w+=/.test(word) && !SHELL_KEYWORDS.has(word));
	return at > 0 && segment.words[at - 1].endsWith("=(") ? -1 : at;
}

function onlyHandlesText(segment: ShellSegment): boolean {
	const at = commandIndex(segment);
	const command = segment.words[at] ?? "";
	return TEXT_COMMANDS.has(basenameOf(command)) || (command === "command" && /^-[vV]$/.test(segment.words[at + 1] ?? ""));
}

/** Programs a text command is told to run, as in `rg --pre CMD` or `man -P CMD`. */
function optionCommands(segment: ShellSegment): string[] {
	const option = COMMAND_OPTIONS.get(basenameOf(segment.words[commandIndex(segment)] ?? ""));
	if (!option) return [];
	return segment.words.flatMap((word, i) => {
		const match = option.exec(word)?.[0];
		if (match === undefined) return [];
		return match === word && !match.endsWith("=") ? (segment.words[i + 1] ?? []) : word.slice(match.length);
	});
}

/** A `$(…)`, backtick or `<(…)` substitution whose commands include a download. */
function isDownload(substitution: string): boolean {
	return (
		/^(?:\$\(|`|<\()/.test(substitution) &&
		parseShell(substitution)
			.pipelines.flat()
			.some((segment) => hasCommand(segment, DOWNLOADER) && !onlyHandlesText(segment))
	);
}

/** True when a command downloads, or is given downloaded text it may pass on. */
function outputsDownload(segment: ShellSegment): boolean {
	return hasCommand(segment, DOWNLOADER) || [...segment.expansions.flat(), ...segment.stdin].some(isDownload);
}

/** Index of the word holding the script or code, or "stdin" when the program is read from there. */
function programSource(words: string[], runner: number, options: { value: RegExp; code: RegExp }): number | "stdin" {
	for (let i = runner + 1; i < words.length; i += 1) {
		const word = words[i];
		if (word === "-" || word === "/dev/stdin") return "stdin";
		if (word === "--") return i + 1 < words.length ? i + 1 : "stdin";
		if (options.value.test(word)) {
			i += 1;
			continue;
		}
		const code = options.code.exec(word)?.[0];
		// `-c CODE` or `--eval CODE`, against `-cCODE` or `--eval=CODE`.
		if (code !== undefined) return code === word ? i + 1 : i;
		if (!/^[-+]/.test(word)) return i;
	}
	return "stdin";
}

/** Interpreters this command starts, with where each one's program comes from. */
function scriptPrograms(segment: ShellSegment): Array<number | "stdin"> {
	const at = commandIndex(segment);
	const launched = LAUNCHERS.has(basenameOf(segment.words[at] ?? ""));
	return segment.words.flatMap((word, i) => {
		const runner = i === at || launched ? SCRIPT_RUNNERS.find(({ name }) => name.test(basenameOf(word))) : undefined;
		if (!runner) return [];
		// `deno run -` and `bun run -` name the program after a subcommand.
		return [programSource(segment.words, segment.words[i + 1] === "run" ? i + 1 : i, runner)];
	});
}

function shellPrograms(segment: ShellSegment): Array<number | "stdin"> {
	const at = commandIndex(segment);
	return segment.words.flatMap((word, i) => {
		if (i === at && (word === "source" || word === ".")) return [i + 1];
		const name = basenameOf(word);
		if (ARGUMENT_RUNNER.test(name)) return segment.words.slice(i + 1).map((_, offset) => i + 1 + offset);
		if (!SHELL_RUNNER.test(name)) return [];
		return [programSource(segment.words, i, SHELL_OPTIONS)];
	});
}

/**
 * `bash -c "$(curl …)"`, `bash <(curl …)`, `bash < <(curl …)`, `$(curl …)`. A download
 * that is only an argument of a script, as in `bash x.sh "$(curl …)"`, is data.
 */
function checkDownloads(segment: ShellSegment, findings: Findings): void {
	const isRun = (program: number | "stdin") =>
		(program === "stdin" ? segment.stdin : (segment.expansions[program] ?? [])).some(isDownload);
	const at = commandIndex(segment);
	const [first] = segment.expansions[at] ?? [];
	const isCommand = first !== undefined && !first.startsWith("<(") && segment.words[at].startsWith(first) && isDownload(first);
	if (isCommand || shellPrograms(segment).some(isRun)) findings.labels.add(REMOTE_SCRIPT_LABEL);
	if (scriptPrograms(segment).some(isRun)) findings.labels.add(REMOTE_CODE_LABEL);
}

function runsScriptFile(segment: ShellSegment): boolean {
	const command = segment.words[commandIndex(segment)] ?? "";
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
		const download = pipeline.findIndex(outputsDownload);
		const fed = download >= 0 ? pipeline.slice(download + 1).filter((segment) => !onlyHandlesText(segment)) : [];
		if (fed.some((segment) => hasCommand(segment, SHELL_RUNNER))) findings.labels.add(REMOTE_SCRIPT_LABEL);
		if (fed.some((segment) => scriptPrograms(segment).includes("stdin"))) findings.labels.add(REMOTE_CODE_LABEL);
		// Text that a shell, a job or a script written here may run is not just text.
		const writesFile = pipeline.some(
			(segment) => hasCommand(segment, /^tee$/) || segment.writeTargets.some((target) => target !== "/dev/null"),
		);
		const mayRunText =
			feedsShell || feedsCode || pipeline.some((segment) => hasCommand(segment, JOB_RUNNER)) || (runsSomething && writesFile);

		for (const segment of pipeline) {
			const textOnly = onlyHandlesText(segment);
			if (!textOnly || mayRunText) {
				applyRules(segment.words.map((word) => (/\s/.test(word) ? "QUOTED" : word)).join(" "), findings);
			}
			if (!textOnly) checkDownloads(segment, findings);
			if (depth <= MAX_NESTING) for (const text of optionCommands(segment)) inspect(text, findings, depth + 1);
			if (writesProtectedPath(segment)) findings.protectedWrite = true;

			// Substitutions this shell expands were parsed as their own pipelines; do not read them again as source.
			const quoted = segment.words
				.map((word, i) => segment.expansions[i].reduce((text, part) => text.replace(part, () => "EXPANDED"), word))
				.filter((word) => /\s/.test(word));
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
