/**
 * Small POSIX-ish shell splitter for the permission gate.
 *
 * It exists so the gate can tell a command from the data it carries: heredoc
 * bodies, quoted arguments, and redirect targets are kept apart. It is not a
 * full shell parser; when it cannot make sense of the input it sets
 * `complete: false` so callers can fall back to matching the raw text.
 */

export interface ShellSegment {
	/** Words with quotes removed. A word containing whitespace was quoted or substituted. */
	words: string[];
	/**
	 * For each word, the `$(…)`, backtick and `<(…)` parts this shell expands.
	 * Single-quoted or escaped ones are left out: they are still only text.
	 */
	expansions: string[][];
	/** Files written by `>`, `>>`, `>|`, `&>`. */
	writeTargets: string[];
	/** Substitutions whose output reaches stdin through `<`, `<<<` or a heredoc. */
	stdin: string[];
	/** Heredoc bodies fed to this command. */
	heredocs: string[];
}

export interface ParsedShell {
	/** Pipelines in order, each a list of `|`-joined segments. Substitutions appear as their own pipelines. */
	pipelines: ShellSegment[][];
	complete: boolean;
}

interface PendingHeredoc {
	delimiter: string;
	stripTabs: boolean;
	expands: boolean;
	segment: ShellSegment;
}

const WORD_BREAK = /[\s;&|<>()]/;

function emptySegment(): ShellSegment {
	return { words: [], expansions: [], writeTargets: [], stdin: [], heredocs: [] };
}

class ShellParser {
	private pos = 0;
	private src: string;
	readonly pipelines: ShellSegment[][] = [];
	complete = true;

	constructor(src: string) {
		this.src = src;
	}

	/** Parse until `closer` (consumed) or the end of input. */
	parseList(closer: ")" | "`" | null): void {
		const src = this.src;
		let segments: ShellSegment[] = [];
		let segment = emptySegment();
		let word = "";
		let hasWord = false;
		let expanded: string[] = [];
		let redirect: "none" | "read" | "here-string" | "write" | "write-fd" = "none";
		let parenDepth = 0;
		let pending: PendingHeredoc[] = [];

		const endWord = () => {
			if (!hasWord) return;
			if (redirect === "none" || redirect === "here-string") {
				segment.words.push(word);
				segment.expansions.push(expanded);
				if (redirect === "here-string") segment.stdin.push(...expanded);
			} else if (redirect === "read") {
				// `< <(…)` reads the output; `< "$(…)"` only names a file.
				segment.stdin.push(...expanded.filter((text) => text.startsWith("<(")));
			} else if (redirect === "write" || (redirect === "write-fd" && !/^(?:\d+|-)$/.test(word))) {
				segment.writeTargets.push(word);
			}
			redirect = "none";
			word = "";
			hasWord = false;
			expanded = [];
		};
		const endSegment = () => {
			endWord();
			redirect = "none";
			if (segment.words.length > 0 || segment.writeTargets.length > 0 || segment.heredocs.length > 0) {
				segments.push(segment);
			}
			segment = emptySegment();
		};
		const endPipeline = () => {
			endSegment();
			if (segments.length > 0) this.pipelines.push(segments);
			segments = [];
		};
		const append = (text: string) => {
			word += text;
			hasWord = true;
		};
		const appendExpansion = (text: string) => {
			append(text);
			expanded.push(text);
		};

		while (this.pos < src.length) {
			const ch = src[this.pos];
			const next = src[this.pos + 1];

			if (closer === "`" && ch === "`") {
				this.pos += 1;
				endPipeline();
				return;
			}
			if (ch === "\\") {
				this.pos += 2;
				if (next !== undefined && next !== "\n") append(next);
				continue;
			}
			if (ch === "'") {
				append(this.readSingleQuoted());
				continue;
			}
			if (ch === '"') {
				append(this.readDoubleQuoted(expanded));
				continue;
			}
			if (ch === "$" && next === "'") {
				this.pos += 1;
				append(this.readAnsiQuoted());
				continue;
			}
			if ((ch === "$" && next === "(") || ch === "`") {
				appendExpansion(this.readSubstitution());
				continue;
			}
			if (ch === "\n") {
				this.pos += 1;
				endWord();
				for (const doc of pending) this.readHeredoc(doc);
				pending = [];
				// A newline straight after `|` continues the pipeline.
				const afterPipe = segments.length > 0 && segment.words.length === 0 && segment.writeTargets.length === 0;
				if (!afterPipe) endPipeline();
				continue;
			}
			if (/\s/.test(ch)) {
				this.pos += 1;
				endWord();
				continue;
			}
			if (ch === "#" && !hasWord) {
				while (this.pos < src.length && src[this.pos] !== "\n") this.pos += 1;
				continue;
			}
			if (ch === "&" && next === ">") {
				this.pos += 1;
				endWord();
				continue;
			}
			if (ch === ";" || ch === "&") {
				this.pos += 1;
				endPipeline();
				continue;
			}
			if (ch === "|") {
				if (next === "|") {
					this.pos += 2;
					endPipeline();
				} else {
					this.pos += next === "&" ? 2 : 1;
					endSegment();
				}
				continue;
			}
			if (ch === "(") {
				const arithmeticEnd = next === "(" ? src.indexOf("))", this.pos) : -1;
				if (arithmeticEnd >= 0) {
					this.pos = arithmeticEnd + 2;
					continue;
				}
				this.pos += 1;
				parenDepth += 1;
				if (hasWord && /^\w+\+?=$/.test(word)) {
					// `list=(…)` holds data, not a subshell.
					append("(");
					endWord();
					continue;
				}
				endPipeline();
				continue;
			}
			if (ch === ")") {
				this.pos += 1;
				endPipeline();
				if (closer === ")" && parenDepth === 0) return;
				parenDepth = Math.max(0, parenDepth - 1);
				continue;
			}
			if (ch === "<" || ch === ">") {
				// `2>` names a descriptor, not an argument.
				if (hasWord && /^\d+$/.test(word)) {
					word = "";
					hasWord = false;
				}
				endWord();
				if (next === "(") {
					this.pos += 1;
					// Keep the `<`, so callers can tell it from a quoted subshell.
					appendExpansion(ch + this.readSubstitution());
				} else if (src.startsWith("<<<", this.pos)) {
					this.pos += 3;
					redirect = "here-string";
				} else if (src.startsWith("<<", this.pos)) {
					this.pos += 2;
					const doc = this.readHeredocStart(segment);
					if (doc) pending.push(doc);
				} else if (ch === "<") {
					this.pos += next === "&" ? 2 : 1;
					redirect = "read";
				} else {
					this.pos += next === ">" || next === "|" || next === "&" ? 2 : 1;
					redirect = next === "&" ? "write-fd" : "write";
				}
				continue;
			}
			append(ch);
			this.pos += 1;
		}

		endPipeline();
		if (closer !== null) this.complete = false;
	}

	private readSingleQuoted(): string {
		const end = this.src.indexOf("'", this.pos + 1);
		if (end < 0) return this.unterminated();
		const text = this.src.slice(this.pos + 1, end);
		this.pos = end + 1;
		return text;
	}

	private readAnsiQuoted(): string {
		let text = "";
		for (let i = this.pos + 1; i < this.src.length; i += 1) {
			if (this.src[i] === "'") {
				this.pos = i + 1;
				return text;
			}
			if (this.src[i] === "\\") {
				i += 1;
				text += this.src[i] === "n" ? "\n" : this.src[i] === "t" ? "\t" : (this.src[i] ?? "");
			} else {
				text += this.src[i];
			}
		}
		return this.unterminated();
	}

	/** Substitutions found inside are also added to `expanded`. */
	private readDoubleQuoted(expanded: string[]): string {
		const src = this.src;
		let text = "";
		this.pos += 1;
		while (this.pos < src.length) {
			const ch = src[this.pos];
			const next = src[this.pos + 1];
			if (ch === '"') {
				this.pos += 1;
				return text;
			}
			if (ch === "\\" && next !== undefined) {
				if (next !== "\n") text += '"\\$`'.includes(next) ? next : `\\${next}`;
				this.pos += 2;
			} else if ((ch === "$" && next === "(") || ch === "`") {
				const substitution = this.readSubstitution();
				text += substitution;
				expanded.push(substitution);
			} else {
				text += ch;
				this.pos += 1;
			}
		}
		this.complete = false;
		return text;
	}

	/** Parse `$(…)`, `(…)` or a backtick substitution as commands; return its source text. */
	private readSubstitution(): string {
		const start = this.pos;
		if (this.src[start] === "`") {
			this.pos += 1;
			this.parseList("`");
		} else {
			const open = this.src.indexOf("(", start);
			const arithmeticEnd = this.src[open + 1] === "(" ? this.src.indexOf("))", open) : -1;
			if (arithmeticEnd >= 0) {
				this.pos = arithmeticEnd + 2;
			} else {
				this.pos = open + 1;
				this.parseList(")");
			}
		}
		return this.src.slice(start, this.pos);
	}

	private readHeredocStart(segment: ShellSegment): PendingHeredoc | null {
		const src = this.src;
		const stripTabs = src[this.pos] === "-";
		if (stripTabs) this.pos += 1;
		while (src[this.pos] === " " || src[this.pos] === "\t") this.pos += 1;
		let delimiter = "";
		let expands = true;
		while (this.pos < src.length && !WORD_BREAK.test(src[this.pos])) {
			const ch = src[this.pos];
			if (ch === "'" || ch === '"') {
				expands = false;
				const end = src.indexOf(ch, this.pos + 1);
				if (end < 0) {
					this.unterminated();
					return null;
				}
				delimiter += src.slice(this.pos + 1, end);
				this.pos = end + 1;
			} else {
				if (ch === "\\") expands = false;
				else delimiter += ch;
				this.pos += 1;
			}
		}
		if (!delimiter) {
			this.complete = false;
			return null;
		}
		return { delimiter, stripTabs, expands, segment };
	}

	private readHeredoc(doc: PendingHeredoc): void {
		const lines: string[] = [];
		let closed = false;
		while (this.pos < this.src.length) {
			const newline = this.src.indexOf("\n", this.pos);
			const end = newline < 0 ? this.src.length : newline;
			const raw = this.src.slice(this.pos, end);
			this.pos = newline < 0 ? end : end + 1;
			const line = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
			if (line === doc.delimiter) {
				closed = true;
				break;
			}
			lines.push(line);
		}
		if (!closed) this.complete = false;
		const body = lines.join("\n");
		doc.segment.heredocs.push(body);
		// An unquoted delimiter means the shell runs substitutions inside the body.
		if (doc.expands) {
			for (const match of body.matchAll(/(?<!\\)(?:\$\(([^)]*)\)|`([^`]*)`)/g)) {
				const nested = parseShell(match[1] ?? match[2] ?? "");
				this.pipelines.push(...nested.pipelines);
				doc.segment.stdin.push(match[0]);
			}
		}
	}

	private unterminated(): string {
		const text = this.src.slice(this.pos + 1);
		this.pos = this.src.length;
		this.complete = false;
		return text;
	}
}

export function parseShell(command: string): ParsedShell {
	const parser = new ShellParser(command);
	parser.parseList(null);
	return { pipelines: parser.pipelines, complete: parser.complete };
}
