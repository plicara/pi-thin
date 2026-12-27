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
 * Options that decide where a program comes from. `value`: the next word is the
 * option's value. `code`: says what to run. `stdin`: read it from stdin.
 * `info`: print something and exit.
 */
interface ProgramOptions {
	value: RegExp;
	code?: RegExp;
	stdin?: RegExp;
	info: RegExp;
}
/** Interpreters that run a program given on stdin. */
const SCRIPT_RUNNERS: Array<ProgramOptions & { name: RegExp }> = [
	{
		name: /^python[\d.]*$/,
		value: /^(?:-\w*[WX]|--check-hash-based-pycs)$/,
		code: /^-(?![WX])\w*[cm]/,
		info: /^(?:-V+|-h|--version|--help)$/, // `-v` is verbose, and still runs stdin.
	},
	{
		name: /^(?:node|deno|bun)[\d.]*$/,
		value: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|input-type))$/,
		code: /^(?:-\w*[ep]|--(?:eval|print|check|test|run)(?![\w-]))/,
		info: /^(?:-[vVh]|--version|--help)$/,
	},
	{ name: /^perl[\d.]*$/, value: /^-I$/, code: /^-(?![IMm])\w*[eE]/, info: /^(?:-[vVh]|--version|--help)$/ },
	{ name: /^ruby[\d.]*$/, value: /^-[CEIr]$/, code: /^-(?![CEIr])\w*e/, info: /^(?:-[vh]|--version|--help)$/ },
	{ name: /^php[\d.]*$/, value: /^-[cdz]$/, code: /^-[rRBFf]/, info: /^(?:-[vhim]|--version|--help)$/ },
];
/** `bash -o pipefail -c CODE`: the code is the first word that is not an option, so `-c` needs no rule. */
const SHELL_OPTIONS: ProgramOptions = {
	value: /^(?:[-+]\w*[oO]|--(?:rcfile|init-file))$/,
	stdin: /^-\w*s$/,
	info: /^--(?:version|help)$/,
};
const STDIN_PATH = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
/** Commands that start the command after their own options, and which of those take a value. */
const LAUNCHERS = new Map<string, { value: RegExp; operands?: number }>([
	["sudo", { value: /^(?:-[CDghpRrTtUu]|--(?:user|group|chdir|host|prompt))$/ }],
	["doas", { value: /^-[Cu]$/ }],
	["env", { value: /^(?:-[Cu]|--(?:unset|chdir))$/ }],
	["exec", { value: /^-a$/ }],
	["command", { value: /^(?!)/ }],
	["nice", { value: /^(?:-n|--adjustment)$/ }],
	["ionice", { value: /^-[cn]$/ }],
	["nohup", { value: /^(?!)/ }],
	["setsid", { value: /^(?!)/ }],
	["stdbuf", { value: /^-[eio]$/ }],
	["timeout", { value: /^(?:-[ks]|--(?:signal|kill-after))$/, operands: 1 }],
	["xargs", { value: /^(?:-[adEILnPs]|--(?:arg-file|delimiter|max-args|max-procs|max-lines|replace))$/ }],
	["chroot", { value: /^(?!)/, operands: 1 }],
]);
/** Launchers with their own subcommands, where the command may be any later word. */
const REMOTE_LAUNCHERS = new Set([
	"su", "ssh", "docker", "podman", "kubectl", "nix", "uv", "poetry", "pipenv", "conda", "mise", "npx", "bunx",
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

/** Where a shell or interpreter takes its program from. */
interface Program {
	/** Index of the word that holds or names it. */
	source: number | "stdin";
	/** The word names a script file, so stdin is only data for it. */
	isFile: boolean;
}

/** The program of the runner at `runner`, or undefined when it only prints, say, its version. */
function programOf(segment: ShellSegment, runner: number, options: ProgramOptions): Program | undefined {
	const { words } = segment;
	let fromStdin = false;
	let isFile = true;
	for (let i = runner + 1; i < words.length; i += 1) {
		const word = words[i];
		if (STDIN_PATH.test(word)) break;
		if (options.info.test(word)) return undefined;
		if (options.stdin?.test(word)) fromStdin = true;
		if (options === SHELL_OPTIONS && /^-\w*c\w*$/.test(word)) isFile = false;
		if (options.value.test(word)) {
			i += 1;
			continue;
		}
		const code = options.code?.exec(word)?.[0];
		// `-c CODE` or `--eval CODE`, against `-cCODE` or `--eval=CODE`.
		if (code !== undefined) return { source: code === word ? i + 1 : i, isFile: false };
		if (word !== "--" && /^[-+]/.test(word)) continue;
		if (fromStdin) break;
		const source = word === "--" ? i + 1 : i;
		if (source >= words.length || STDIN_PATH.test(words[source])) break;
		return { source, isFile: isFile && segment.expansions[source].length === 0 };
	}
	return { source: "stdin", isFile: false };
}

/** Skip options and option values before the command word. */
function skipOptions(words: string[], start: number, value: RegExp): number {
	let i = start;
	while (i < words.length) {
		const word = words[i];
		if (word === "--") return i + 1;
		if (/^-/.test(word) && word !== "-") {
			i += !word.includes("=") && value.test(word) ? 2 : 1;
			continue;
		}
		break;
	}
	return i;
}

const DOCKER_GLOBAL_VALUE = /^(?:-[Hcl]|--(?:host|log-level|config|context|tlscacert|tlscert|tlskey))$/;
const DOCKER_EXEC_VALUE = /^(?:-[euw]|--(?:env|env-file|user|workdir|detach-keys|platform))$/;
const DOCKER_RUN_FLAGS = new Set([
	"-d", "-i", "-t", "-P", "-q",
	"--detach", "--interactive", "--tty", "--rm", "--privileged", "--init", "--read-only",
	"--oom-kill-disable", "--publish-all", "--no-healthcheck", "--sig-proxy", "--disable-content-trust", "--quiet",
]);
const KUBECTL_VALUE =
	/^(?:-[cfnls]|--(?:container|filename|namespace|context|kubeconfig|selector|server|token|user|cluster|request-timeout|pod-running-timeout|cache-dir|certificate-authority|client-certificate|client-key|password|username))$/;

function dockerExecCommand(words: string[], start: number): number[] {
	const container = skipOptions(words, start, DOCKER_EXEC_VALUE);
	let command = container + 1;
	if (words[command] === "--") command += 1;
	return command < words.length ? [command] : [];
}

function dockerRunCommand(words: string[], start: number): number[] {
	let i = start;
	while (i < words.length) {
		const word = words[i];
		if (word === "--") {
			i += 1;
			break;
		}
		if (!/^-/.test(word) || word === "-") break;
		if (DOCKER_RUN_FLAGS.has(word) || word.includes("=")) {
			i += 1;
			continue;
		}
		if (/^-[a-zA-Z]+$/.test(word)) {
			i += "acehlmpuvw".includes(word[word.length - 1]) ? 2 : 1;
			continue;
		}
		// Long options take a value unless they are in the flag list above.
		i += 2;
	}
	const image = i;
	if (image >= words.length) return [];
	const positions = [image];
	if (image + 1 < words.length) positions.push(image + 1);
	return positions;
}

function dockerCommands(words: string[], at: number): number[] {
	let i = at + 1;
	while (i < words.length && /^-/.test(words[i]) && words[i] !== "-") {
		i += !words[i].includes("=") && DOCKER_GLOBAL_VALUE.test(words[i]) ? 2 : 1;
	}
	const sub = words[i];
	if (sub === undefined) return [];
	i += 1;
	if (sub === "exec") return dockerExecCommand(words, i);
	if (sub === "run" || sub === "create") return dockerRunCommand(words, i);
	if (sub === "compose") {
		while (i < words.length && /^-/.test(words[i]) && words[i] !== "-") i += 1;
		const action = words[i];
		i += 1;
		if (action === "exec") return dockerExecCommand(words, i);
		if (action === "run") return dockerRunCommand(words, i);
	}
	return [];
}

function kubectlCommands(words: string[], at: number): number[] {
	let i = at + 1;
	while (i < words.length && /^-/.test(words[i]) && words[i] !== "-") {
		i += !words[i].includes("=") && KUBECTL_VALUE.test(words[i]) ? 2 : 1;
	}
	if (words[i] !== "exec") return [];
	i += 1;
	while (i < words.length) {
		const word = words[i];
		if (word === "--") {
			i += 1;
			break;
		}
		if (/^-/.test(word) && word !== "-") {
			i += !word.includes("=") && KUBECTL_VALUE.test(word) ? 2 : 1;
			continue;
		}
		break;
	}
	// First operand is the pod; the next word (after optional --) is the command.
	i += 1;
	if (words[i] === "--") i += 1;
	return i < words.length ? [i] : [];
}

const RUN_LAUNCHERS = new Map<string, { subcommands: string[]; globalValue: RegExp; value: RegExp }>([
	[
		"uv",
		{
			subcommands: ["run"],
			globalValue: /^(?:-C|--(?:directory|project|config-file|cache-dir|python|python-preference|color|group))$/,
			value: /^(?:-p|--(?:with|with-editable|with-requirements|python|project|directory|env-file|group|extra|package|script|config-file|index-strategy|index-url|extra-index-url|resolution|prerelease|fork-strategy|constraints|override|build-constraints))$/,
		},
	],
	[
		"poetry",
		{
			subcommands: ["run"],
			globalValue: /^(?:-C|--(?:directory|project))$/,
			value: /^(?:-C|--(?:with|without|only|extras|group|directory|project))$/,
		},
	],
	["pipenv", { subcommands: ["run"], globalValue: /^(?:--(?:project|venv|python))$/, value: /^(?!)/ }],
	[
		"conda",
		{
			subcommands: ["run"],
			globalValue: /^(?:--(?:json|debug|quiet|verbose))$/,
			value: /^(?:-n|--name|-p|--prefix|--cwd|--platform)$/,
		},
	],
	[
		"mise",
		{
			subcommands: ["exec", "x"],
			globalValue: /^(?:-C|--cd|--(?:config|config-file|env|profile))$/,
			value: /^(?:-C|--cd|--(?:config|config-file|env|profile|tool))$/,
		},
	],
]);

function positionalAfter(words: string[], start: number, value: RegExp): number | undefined {
	const index = skipOptions(words, start, value);
	return index < words.length ? index : undefined;
}

function remoteCommands(words: string[], at: number, name: string): number[] {
	if (name === "ssh" || name === "su") return [at];
	if (name === "docker" || name === "podman") return dockerCommands(words, at);
	if (name === "kubectl") return kubectlCommands(words, at);
	if (name === "npx" || name === "bunx") {
		const index = positionalAfter(
			words,
			at + 1,
			/^(?:-[pwc]|--(?:package|call|node-options|npm|cache|registry|workspace|userconfig))$/,
		);
		return index === undefined ? [] : [index];
	}
	const launcher = RUN_LAUNCHERS.get(name);
	if (!launcher) return [];
	const sub = positionalAfter(words, at + 1, launcher.globalValue);
	if (sub === undefined) return [];
	let start = sub + 1;
	if (words[sub] === "tool" && words[start] === "run") start += 1;
	else if (!launcher.subcommands.includes(words[sub])) return [];
	const command = positionalAfter(words, start, launcher.value);
	return command === undefined ? [] : [command];
}

/** Positions where the command, or one it launches as in `sudo -u me timeout 5 CMD`, may stand. */
function launchedAt(segment: ShellSegment): number[] {
	const { words } = segment;
	let at = commandIndex(segment);
	for (;;) {
		const name = basenameOf(words[at] ?? "");
		if (REMOTE_LAUNCHERS.has(name)) return remoteCommands(words, at, name);
		const launcher = LAUNCHERS.get(name);
		if (!launcher) return words[at] === undefined ? [] : [at];
		let operands = launcher.operands ?? 0;
		for (at += 1; at < words.length; at += 1) {
			if (launcher.value.test(words[at])) at += 1;
			else if (!/^-|^\w+=/.test(words[at])) {
				if (operands === 0) break;
				operands -= 1;
			}
		}
	}
}

function scriptPrograms(segment: ShellSegment): Program[] {
	return launchedAt(segment).flatMap((at) => {
		const options = SCRIPT_RUNNERS.find(({ name }) => name.test(basenameOf(segment.words[at])));
		if (!options) return [];
		// `deno run -` and `bun run -` name the program after a subcommand.
		return programOf(segment, segment.words[at + 1] === "run" ? at + 1 : at, options) ?? [];
	});
}

function shellPrograms(segment: ShellSegment): Program[] {
	const { words } = segment;
	const command = commandIndex(segment);
	const positions = new Set(launchedAt(segment));
	if (command >= 0) positions.add(command);
	const programs: Program[] = [];
	for (const i of [...positions].sort((a, b) => a - b)) {
		const word = words[i];
		if (word === undefined) continue;
		const name = basenameOf(word);
		if (i === command && /^(?:source|\.)$/.test(word)) {
			const program = programOf(segment, i, { value: /^(?!)/, info: /^(?!)/ });
			return program ? [program] : [];
		}
		if (ARGUMENT_RUNNER.test(name)) {
			// `ssh host` and `su` start a shell that reads stdin.
			programs.push({ source: "stdin", isFile: false });
			for (let source = i + 1; source < words.length; source += 1) programs.push({ source, isFile: false });
		} else if (SHELL_RUNNER.test(name)) {
			const program = programOf(segment, i, SHELL_OPTIONS);
			if (program) programs.push(program);
			// What follows a script file is its arguments.
			if (program?.isFile) break;
		}
	}
	return programs;
}

/** Split an `env -S` string roughly the way env does: whitespace and quotes, no shell operators. */
function splitEnvString(text: string): string[] {
	const words: string[] = [];
	let word = "";
	let hasWord = false;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (quote !== null) {
			if (ch === quote) quote = null;
			else if (ch === "\\" && quote === '"' && i + 1 < text.length) {
				i += 1;
				word += text[i];
			} else word += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			hasWord = true;
		} else if (ch === "\\" && i + 1 < text.length) {
			i += 1;
			word += text[i];
			hasWord = true;
		} else if (/\s/.test(ch)) {
			if (hasWord) {
				words.push(word);
				word = "";
				hasWord = false;
			}
		} else {
			word += ch;
			hasWord = true;
		}
	}
	if (hasWord) words.push(word);
	return words;
}

function shellQuote(word: string): string {
	return `'${word.replaceAll("'", "'\\''")}'`;
}

/** Commands run through `env -S STRING`, where STRING is split into the command and its arguments. */
function envSplitPrograms(segment: ShellSegment): Array<{ text: string; downloaded: boolean }> {
	const { words } = segment;
	const at = commandIndex(segment);
	if (basenameOf(words[at] ?? "") !== "env") return [];
	for (let i = at + 1; i < words.length; i += 1) {
		const word = words[i];
		let split: string | undefined;
		let splitIndex = i;
		if (word === "-S" || word === "--split-string") {
			if (i + 1 >= words.length) return [];
			i += 1;
			split = words[i];
			splitIndex = i;
		} else if (word.startsWith("-S") && word.length > 2) {
			split = word.slice(2);
		} else if (word.startsWith("--split-string=")) {
			split = word.slice("--split-string=".length);
		}
		if (split === undefined) {
			if (word === "-u" || word === "--unset" || word === "-C" || word === "--chdir" || word === "-P") i += 1;
			else if (!/^-/.test(word) && !/^\w+=/.test(word)) break;
			continue;
		}
		const rest = words.slice(i + 1);
		const text = [...splitEnvString(split), ...rest].map(shellQuote).join(" ");
		const downloaded = segment.expansions[splitIndex]?.some(isDownload) ?? false;
		return [{ text, downloaded }];
	}
	return [];
}

/**
 * `curl … | bash`, `bash -c "$(curl …)"`, `bash <(curl …)`, `bash < <(curl …)`, `$(curl …)`.
 * A download that is only an argument or the stdin of a script file, as in
 * `curl … | bash x.sh`, is data. Piped into other shell code it may still be run.
 */
function checkDownloads(segment: ShellSegment, piped: boolean, onStdin: boolean, findings: Findings): void {
	const isRun = ({ source }: Program) =>
		source === "stdin" ? piped || onStdin : (segment.expansions[source] ?? []).some(isDownload);
	const at = commandIndex(segment);
	const [first] = segment.expansions[at] ?? [];
	const isCommand = first !== undefined && !first.startsWith("<(") && segment.words[at].startsWith(first) && isDownload(first);
	if (isCommand || shellPrograms(segment).some((program) => isRun(program) || (piped && !program.isFile))) {
		findings.labels.add(REMOTE_SCRIPT_LABEL);
	}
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

/** `stdinDownload`: the code is run by a shell whose stdin is a download, so its commands may read it. */
function inspect(command: string, findings: Findings, depth = 0, stdinDownload = false): void {
	const { pipelines, complete } = parseShell(command);
	if (!complete || depth > MAX_NESTING) inspectRaw(command, findings);

	const segments = pipelines.flat();
	const runsSomething = segments.some(
		(segment) => hasCommand(segment, SHELL_RUNNER) || hasCommand(segment, CODE_RUNNER) || runsScriptFile(segment),
	);

	for (const pipeline of pipelines) {
		const feedsShell = pipeline.some((segment) => hasCommand(segment, SHELL_RUNNER));
		const feedsCode = pipeline.some((segment) => hasCommand(segment, CODE_RUNNER));
		const download = stdinDownload ? 0 : pipeline.findIndex(outputsDownload);
		// Text that a shell, a job or a script written here may run is not just text.
		const writesFile = pipeline.some(
			(segment) => hasCommand(segment, /^tee$/) || segment.writeTargets.some((target) => target !== "/dev/null"),
		);
		const mayRunText =
			feedsShell || feedsCode || pipeline.some((segment) => hasCommand(segment, JOB_RUNNER)) || (runsSomething && writesFile);

		for (const [position, segment] of pipeline.entries()) {
			const textOnly = onlyHandlesText(segment);
			if (!textOnly || mayRunText) {
				applyRules(segment.words.map((word) => (/\s/.test(word) ? "QUOTED" : word)).join(" "), findings);
			}
			const piped = download >= 0 && position > download;
			const onStdin = piped || (stdinDownload && position === 0) || segment.stdin.some(isDownload);
			if (!textOnly) checkDownloads(segment, piped, onStdin, findings);
			if (depth <= MAX_NESTING) {
				for (const text of optionCommands(segment)) inspect(text, findings, depth + 1);
				for (const { text, downloaded } of envSplitPrograms(segment)) {
					if (downloaded) findings.labels.add(REMOTE_SCRIPT_LABEL);
					inspect(text, findings, depth + 1, onStdin);
				}
			}
			if (writesProtectedPath(segment)) findings.protectedWrite = true;

			// Substitutions this shell expands were parsed as their own pipelines; do not read them again as source.
			const texts = segment.words.map((word, i) =>
				segment.expansions[i].reduce((text, part) => text.replace(part, () => "EXPANDED"), word),
			);
			const quoted = texts.filter((word) => /\s/.test(word));
			if (feedsShell && depth <= MAX_NESTING) {
				for (const text of [...quoted, ...segment.heredocs]) inspect(text, findings, depth + 1);
				if (onStdin && !textOnly) {
					for (const { source, isFile } of shellPrograms(segment)) {
						if (source !== "stdin" && !isFile && texts[source]) inspect(texts[source], findings, depth + 1, true);
					}
				}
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
