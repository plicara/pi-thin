/**
 * Read-only raw-session memory index for pi-thin.
 *
 * Source of truth is Pi's own JSONL session files. This module builds a
 * disposable SQLite FTS5 index over them: it never writes session files.
 */
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SEARCH_ROLES = ["user", "assistant", "tool", "summary", "custom"] as const;
export type SearchRole = (typeof SEARCH_ROLES)[number];

/** Long entries are indexed in chunks, so a hit can say where in the entry it is. */
export const INDEX_CHUNK_CHARS = 8_000;
/** Bump when extraction changes, so an index built by older code is rebuilt. */
const INDEX_VERSION = 3;
/**
 * log_read stays under Pi's 50 KB / 2000-line tool output limit: the requested
 * entry gets most of it and the neighbours share the rest.
 */
const READ_TARGET_BYTES = 34_000;
const READ_TARGET_LINES = 1_400;
const READ_NEIGHBOUR_BYTES = 12_000;
const READ_NEIGHBOUR_LINES = 400;
/**
 * pi-thin's own tools are left out of the index. Pi saves a tool call before
 * running it, so log_search would otherwise rank its own query first.
 */
const UNINDEXED_TOOLS = new Set(["log_search", "log_read", "log_list", "context_status"]);
/** Long enough for another process to finish building a large index. */
const LOCK_WAIT_MS = 20_000;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 25;
/** Rows fetched per requested hit, to leave room for several chunks of one entry. */
const MAX_CHUNKS_PER_HIT = 20;

const ROLE_SET = new Set<string>(SEARCH_ROLES);

export interface SyncStats {
	files: number;
	changed: number;
	removed: number;
	events: number;
}

export interface SearchHit {
	sessionId: string;
	sessionName: string | null;
	cwd: string;
	entryId: string;
	role: string;
	kind: string;
	ts: string;
	/** Character offset of the matching part, for log_read. */
	offset: number;
	snippet: string;
	/** Matches only some of the words. These come after the full matches. */
	partial: boolean;
}

export interface SessionSummary {
	sessionId: string;
	name: string | null;
	cwd: string;
	startedAt: string;
	eventCount: number;
}

export interface ReadEntry {
	id: string;
	type: string;
	role: string;
	kind: string;
	timestamp: string;
	text: string;
	/** Start of `text` within the full entry, and the full length, in characters. */
	offset: number;
	totalChars: number;
	/** Where to continue when `text` stops short of the end. */
	nextOffset: number | null;
}

export interface ReadResult {
	sessionId: string;
	sessionName: string | null;
	cwd: string;
	requestedEntryId: string;
	entries: ReadEntry[];
}

export interface SessionRootOptions {
	agentDir: string;
	cwd: string;
	sessionDir?: string;
	currentSessionFile?: string;
}

export interface SearchOptions {
	query: string;
	limit?: number;
	scope?: "all" | "cwd" | "session";
	cwd?: string;
	/** Current session id, for scope "session". */
	sessionId?: string;
	role?: string;
	/** Local dates (YYYY-MM-DD), both inclusive. */
	since?: string;
	until?: string;
	sort?: "relevance" | "oldest" | "newest";
	/**
	 * Entries to leave out, such as those the model can already see. Id and time
	 * together, because a fork copies both: this hides the copies as well.
	 */
	exclude?: Array<{ id: string; ts: string }>;
}

export interface ReadOptions {
	session: string;
	entryId: string;
	before?: number;
	after?: number;
	/** Character offset into the requested entry, for reading long entries in parts. */
	offset?: number;
	roots: string[];
}

interface IndexedEvent {
	entryId: string;
	role: string;
	kind: string;
	ts: string;
	text: string;
}

interface ParsedSession {
	sessionId: string;
	cwd: string;
	startedAt: string;
	name: string | null;
	events: IndexedEvent[];
}

interface SessionRow {
	file: string;
	sessionId: string;
	name: string | null;
	cwd: string;
	startedAt: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function expandHome(value: string): string {
	if (value === "~") return process.env.HOME ?? value;
	if (value.startsWith("~/")) return resolve(process.env.HOME ?? "", value.slice(2));
	return value;
}

/**
 * Session locations to index: the default/agent sessions root, an explicit
 * session dir, and the directory holding the current session file.
 */
export function resolveSessionRoots(options: SessionRootOptions): string[] {
	const roots = new Set<string>();
	roots.add(resolve(options.agentDir, "sessions"));
	if (options.sessionDir) roots.add(resolve(options.cwd, expandHome(options.sessionDir)));
	const envDir = process.env.PI_CODING_AGENT_SESSION_DIR;
	if (envDir) roots.add(resolve(expandHome(envDir)));
	if (options.currentSessionFile) roots.add(dirname(resolve(options.currentSessionFile)));
	return [...roots];
}

/** Walk session roots for `.jsonl` files without following symlinks. */
export function discoverSessionFiles(roots: string[]): string[] {
	const files = new Set<string>();
	const visitedDirs = new Set<string>();

	const walk = (dir: string) => {
		let realDir: string;
		try {
			realDir = realpathSync(dir);
		} catch {
			return;
		}
		if (visitedDirs.has(realDir)) return;
		visitedDirs.add(realDir);

		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const child = resolve(dir, name);
			let stat;
			try {
				stat = lstatSync(child);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) {
				walk(child);
			} else if (stat.isFile() && name.endsWith(".jsonl")) {
				files.add(child);
			}
		}
	};

	for (const root of roots) {
		if (existsSync(root)) walk(root);
	}
	return [...files].sort();
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		const part = asRecord(item);
		if (!part) {
			if (typeof item === "string") parts.push(item);
			continue;
		}
		const type = part.type;
		if ((type === "text" || type === "input_text" || type === "output_text") && typeof part.text === "string") {
			parts.push(part.text);
		} else if (type === "image" || type === "input_image" || type === "image_url") {
			parts.push("[image]");
		}
	}
	return parts.join("\n");
}

/**
 * Render tool arguments with strings left raw. JSON escaping would turn a line
 * break into a literal `\n` that the tokenizer glues onto the next word.
 */
function renderToolArgs(value: unknown, path = ""): string[] {
	const label = path ? `${path}: ` : "";
	if (typeof value === "string") return [`${label}${value}`];
	if (Array.isArray(value)) return value.flatMap((item, i) => renderToolArgs(item, `${path}[${i}]`));
	const record = asRecord(value);
	if (record) {
		return Object.entries(record).flatMap(([key, item]) => renderToolArgs(item, path ? `${path}.${key}` : key));
	}
	return value === undefined ? [] : [`${label}${String(value)}`];
}

function toolCallsFromContent(content: unknown, forIndex: boolean): string[] {
	if (!Array.isArray(content)) return [];
	const calls: string[] = [];
	for (const item of content) {
		const part = asRecord(item);
		if (!part) continue;
		if (part.type !== "toolCall" && part.type !== "tool_use") continue;
		const name = typeof part.name === "string" ? part.name : "tool";
		if (forIndex && UNINDEXED_TOOLS.has(name)) continue;
		calls.push(`[tool call] ${name}: ${renderToolArgs(part.arguments ?? part.input ?? part.args).join("\n")}`);
	}
	return calls;
}

/** Split at line breaks where possible, so words are not cut in half. */
function chunkText(text: string): Array<{ offset: number; text: string }> {
	const chunks: Array<{ offset: number; text: string }> = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(text.length, start + INDEX_CHUNK_CHARS);
		if (end < text.length) {
			const window = text.slice(start, end);
			const cut = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" ")) + 1;
			if (cut > INDEX_CHUNK_CHARS / 2) end = start + cut;
		}
		chunks.push({ offset: start, text: text.slice(start, end) });
		start = end;
	}
	return chunks;
}

function isRole(value: string): value is SearchRole {
	return ROLE_SET.has(value);
}

/**
 * Convert one session entry into an event, or null if not conversational.
 * The index leaves out pi-thin's own tool traffic; reading keeps it.
 */
function extractEntryEvent(entry: Record<string, unknown>, forIndex: boolean): IndexedEvent | null {
	const entryId = typeof entry.id === "string" ? entry.id : "";
	const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
	const type = entry.type;

	if (type === "message") {
		const message = asRecord(entry.message);
		if (!message) return null;
		const role = typeof message.role === "string" ? message.role : "";
		if (role === "system") return null;
		if (role === "user") {
			const text = textFromContent(message.content).trim();
			if (!text) return null;
			return { entryId, role: "user", kind: "message", ts, text };
		}
		if (role === "assistant") {
			const blocks: string[] = [];
			const text = textFromContent(message.content).trim();
			if (text) blocks.push(text);
			blocks.push(...toolCallsFromContent(message.content, forIndex));
			const joined = blocks.join("\n").trim();
			if (!joined) return null;
			return { entryId, role: "assistant", kind: "message", ts, text: joined };
		}
		if (role === "toolResult") {
			const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
			if (forIndex && UNINDEXED_TOOLS.has(toolName)) return null;
			const text = textFromContent(message.content).trim();
			if (!text) return null;
			return {
				entryId,
				role: "tool",
				kind: toolName,
				ts,
				text: `[tool result: ${toolName}]\n${text}`,
			};
		}
		if (role === "bashExecution") {
			const command = typeof message.command === "string" ? message.command : "";
			const output = typeof message.output === "string" ? message.output : "";
			const text = [command ? `$ ${command}` : "", output].filter(Boolean).join("\n").trim();
			if (!text) return null;
			return { entryId, role: "tool", kind: "bash", ts, text };
		}
		if (role === "custom") {
			const text = textFromContent(message.content).trim();
			if (!text) return null;
			return { entryId, role: "custom", kind: "message", ts, text };
		}
		return null;
	}

	if (type === "compaction" || type === "branch_summary") {
		const summary = typeof entry.summary === "string" ? entry.summary : "";
		const text = summary.trim();
		if (!text) return null;
		return { entryId, role: "summary", kind: type, ts, text };
	}

	if (type === "custom_message") {
		const text = textFromContent(entry.content).trim();
		if (!text) return null;
		const customType = typeof entry.customType === "string" ? entry.customType : "custom";
		return { entryId, role: "custom", kind: customType, ts, text };
	}

	return null;
}

/** Parse one Pi session JSONL file. Malformed lines are skipped. */
export function parseSessionFile(file: string): ParsedSession | null {
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}

	let header: Record<string, unknown> | null = null;
	const events: IndexedEvent[] = [];
	let name: string | null = null;
	let firstTimestamp = "";

	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		const entry = asRecord(parsed);
		if (!entry) continue;
		if (entry.type === "session") {
			if (!header) header = entry;
			continue;
		}
		if (!firstTimestamp && typeof entry.timestamp === "string") firstTimestamp = entry.timestamp;
		if (entry.type === "session_info") {
			name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : null;
			continue;
		}
		const event = extractEntryEvent(entry, true);
		if (event) events.push(event);
	}

	if (!header) return null;
	const sessionId =
		typeof header.id === "string" && header.id
			? header.id
			: basename(file).replace(/\.jsonl$/, "");
	const cwd = typeof header.cwd === "string" ? header.cwd : "";
	const startedAt =
		typeof header.timestamp === "string" && header.timestamp ? header.timestamp : firstTimestamp;

	return { sessionId, cwd, startedAt, name, events };
}

/** Longest slice from `start` that fits both budgets without splitting a character. */
function sliceWithin(text: string, start: number, maxBytes: number, maxLines: number): { text: string; end: number } {
	let bytes = 0;
	let lines = 1;
	let end = start;
	while (end < text.length) {
		const char = String.fromCodePoint(text.codePointAt(end) as number);
		bytes += Buffer.byteLength(char);
		if (char === "\n") lines += 1;
		if (bytes > maxBytes || lines > maxLines) break;
		end += char.length;
	}
	return { text: text.slice(start, end), end };
}

function parseEntryForRead(
	entry: Record<string, unknown>,
	budget: { offset: number; maxBytes: number; maxLines: number },
): ReadEntry {
	const type = typeof entry.type === "string" ? entry.type : "unknown";
	const event = extractEntryEvent(entry, false);
	let full = event?.text;
	if (full === undefined) {
		full = `[${type} entry]`;
		if (type === "custom" && typeof entry.customType === "string") full = `[custom: ${entry.customType}]`;
		if (type === "system") full = "[system prompt state]";
	}
	if (budget.offset > 0 && budget.offset >= full.length) {
		throw new Error(`offset ${budget.offset} is past the end of the entry (${full.length} chars)`);
	}
	const { text, end } = sliceWithin(full, budget.offset, budget.maxBytes, budget.maxLines);
	return {
		id: event?.entryId ?? (typeof entry.id === "string" ? entry.id : ""),
		type,
		role: event?.role ?? "meta",
		kind: event?.kind ?? type,
		timestamp: event?.ts ?? (typeof entry.timestamp === "string" ? entry.timestamp : ""),
		text,
		offset: budget.offset,
		totalChars: full.length,
		nextOffset: end < full.length ? end : null,
	};
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
	return Math.min(max, Math.max(min, n));
}

/** UTC timestamp of local midnight on `date`, or on the day after it. */
function localMidnight(name: string, date: string, dayOffset: 0 | 1): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
	const [year, month, day] = match ? match.slice(1).map(Number) : [0, 0, 0];
	const midnight = new Date(year, month - 1, day + dayOffset);
	const real = new Date(year, month - 1, day);
	if (!match || real.getMonth() !== month - 1 || real.getDate() !== day) {
		throw new Error(`${name} must be a date like 2026-12-08`);
	}
	return midnight.toISOString();
}

function queryTerms(query: string): string[] {
	const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const term of terms) {
		const lower = term.toLowerCase();
		if (!lower || seen.has(lower)) continue;
		seen.add(lower);
		unique.push(term);
		if (unique.length >= 12) break;
	}
	return unique;
}

function ftsQuery(terms: string[], operator: "AND" | "OR"): string {
	return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(` ${operator} `);
}

function cleanSnippet(snippet: unknown): string {
	const text = String(snippet ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > 700 ? `${text.slice(0, 700)}…` : text;
}

function pathInsideRoots(file: string, roots: string[]): boolean {
	let realFile: string;
	try {
		realFile = realpathSync(file);
	} catch {
		return false;
	}
	for (const root of roots) {
		try {
			const realRoot = realpathSync(root);
			if (realFile === realRoot || realFile.startsWith(realRoot + sep)) return true;
		} catch {
			// Missing root cannot contain the file.
		}
	}
	return false;
}

/** SQLite's "malformed" and "not a database" errors, including their extended codes. */
export function isDamagedIndex(error: unknown): boolean {
	const code = (error as { errcode?: unknown } | null)?.errcode;
	return typeof code === "number" && [11, 26].includes(code & 0xff);
}

export class SessionIndex {
	dbPath: string;
	private db: DatabaseSync | null = null;

	constructor(dbPath: string) {
		this.dbPath = dbPath;
	}

	private open(): DatabaseSync {
		if (this.db) return this.db;
		mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
		try {
			chmodSync(dirname(this.dbPath), 0o700);
		} catch {
			// Best effort; some filesystems do not support chmod.
		}
		const db = new DatabaseSync(this.dbPath);
		try {
			// Other Pi processes share this file. No WAL: switching to it fails at once
			// when another process has the file open, without honouring this timeout.
			db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
			db.exec("PRAGMA synchronous = NORMAL");
			db.exec("BEGIN IMMEDIATE");
			const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
			if (version.user_version !== INDEX_VERSION) {
				db.exec("DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS events_fts;");
				db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
			}
			db.exec(`
				CREATE TABLE IF NOT EXISTS sessions (
					file TEXT PRIMARY KEY,
					session_id TEXT NOT NULL,
					cwd TEXT NOT NULL,
					name TEXT,
					started_at TEXT NOT NULL,
					mtime_ms REAL NOT NULL,
					size INTEGER NOT NULL,
					event_count INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS idx_sessions_session_id ON sessions(session_id);
				CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
				CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
					text,
					file UNINDEXED,
					session_id UNINDEXED,
					entry_id UNINDEXED,
					role UNINDEXED,
					kind UNINDEXED,
					ts UNINDEXED,
					chunk_offset UNINDEXED,
					tokenize = 'porter unicode61'
				);
			`);
			db.exec("COMMIT");
		} catch (error) {
			db.close();
			throw error;
		}
		try {
			chmodSync(this.dbPath, 0o600);
		} catch {
			// Best effort; some filesystems do not support chmod.
		}
		this.db = db;
		return db;
	}

	close(): void {
		if (!this.db) return;
		this.db.close();
		this.db = null;
	}

	/** Delete the index files. The next sync rebuilds them from the session logs. */
	reset(): void {
		try {
			this.close();
		} catch {
			// A damaged database may fail to close cleanly.
		}
		this.db = null;
		for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(this.dbPath + suffix, { force: true });
	}

	/** Incrementally index changed session files and drop vanished ones. */
	sync(roots: string[]): SyncStats {
		const db = this.open();
		const files = discoverSessionFiles(roots).flatMap((file) => {
			try {
				const { mtimeMs, size } = statSync(file);
				return [{ file, mtimeMs, size }];
			} catch {
				return [];
			}
		});
		const discovered = new Set(files.map(({ file }) => file));
		const stats: SyncStats = { files: files.length, changed: 0, removed: 0, events: 0 };

		const pendingWork = () => {
			const rows = db.prepare("SELECT file, mtime_ms, size FROM sessions").all() as Array<{ file: string; mtime_ms: number; size: number }>;
			const known = new Map(rows.map((row) => [row.file, row]));
			return {
				known,
				changed: files.filter(({ file, mtimeMs, size }) => {
					const row = known.get(file);
					return !row || row.size !== size || Math.abs(row.mtime_ms - mtimeMs) >= 1;
				}),
				removed: rows.filter((row) => !discovered.has(row.file)).map((row) => row.file),
			};
		};
		const pending = pendingWork();
		if (pending.changed.length === 0 && pending.removed.length === 0) return stats;

		db.exec("BEGIN IMMEDIATE");
		try {
			// Look again: another Pi process may have done the work while we waited for the lock.
			const { known, changed, removed } = pendingWork();
			const deleteEvents = db.prepare("DELETE FROM events_fts WHERE file = ?");
			const deleteSession = db.prepare("DELETE FROM sessions WHERE file = ?");
			const insertSession = db.prepare(
				"INSERT INTO sessions (file, session_id, cwd, name, started_at, mtime_ms, size, event_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const insertEvent = db.prepare(
				"INSERT INTO events_fts (text, file, session_id, entry_id, role, kind, ts, chunk_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const forget = (file: string) => {
				deleteEvents.run(file);
				deleteSession.run(file);
			};

			for (const { file, mtimeMs, size } of changed) {
				const parsed = parseSessionFile(file);
				// Also when a file no longer parses, so it leaves no stale results behind.
				if (known.has(file)) forget(file);
				if (!parsed) continue;
				insertSession.run(file, parsed.sessionId, parsed.cwd, parsed.name, parsed.startedAt, mtimeMs, size, parsed.events.length);
				for (const event of parsed.events) {
					for (const chunk of chunkText(event.text)) {
						insertEvent.run(chunk.text, file, parsed.sessionId, event.entryId, event.role, event.kind, event.ts, chunk.offset);
					}
				}
				stats.changed += 1;
				stats.events += parsed.events.length;
			}
			for (const file of removed) forget(file);
			stats.removed = removed.length;
			db.exec("COMMIT");
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Ignore rollback errors.
			}
			throw error;
		}
		return stats;
	}

	search(options: SearchOptions): SearchHit[] {
		const db = this.open();
		const terms = queryTerms(String(options.query ?? ""));
		if (terms.length === 0) throw new Error("query must contain at least one word or number");
		const limit = clampInt(options.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
		const scope = options.scope ?? "all";
		const sort = options.sort ?? "relevance";
		if (options.role !== undefined && !isRole(options.role)) {
			throw new Error(`role must be one of: ${SEARCH_ROLES.join(", ")}`);
		}
		const role = options.role;
		const cwd = options.cwd ?? "";

		const since = options.since ? localMidnight("since", options.since, 0) : null;
		const before = options.until ? localMidnight("until", options.until, 1) : null;

		const run = (operator: "AND" | "OR") => {
			const clauses = ["events_fts MATCH ?"];
			const params: Array<string> = [ftsQuery(terms, operator)];
			if (role) {
				clauses.push("events_fts.role = ?");
				params.push(role);
			}
			if (scope === "cwd") {
				clauses.push("s.cwd = ?");
				params.push(cwd);
			} else if (scope === "session") {
				clauses.push("events_fts.session_id = ?");
				params.push(options.sessionId ?? "");
			}
			if (since) {
				clauses.push("events_fts.ts >= ?");
				params.push(since);
			}
			if (before) {
				clauses.push("events_fts.ts <> '' AND events_fts.ts < ?");
				params.push(before);
			}
			// Any-word matches are too loose to order by date alone: take the best, then sort those.
			const byDate = sort !== "relevance" && operator === "AND";
			const order = byDate ? `events_fts.ts ${sort === "oldest" ? "ASC" : "DESC"}, rank` : "rank";
			if (options.exclude) {
				clauses.push("(events_fts.entry_id || '/' || events_fts.ts) NOT IN (SELECT value FROM json_each(?))");
				params.push(JSON.stringify(options.exclude.map(({ id, ts }) => `${id}/${ts}`)));
			}
			const sql = `
				SELECT
					events_fts.session_id AS sessionId,
					s.name AS sessionName,
					s.cwd AS cwd,
					events_fts.entry_id AS entryId,
					events_fts.role AS role,
					events_fts.kind AS kind,
					events_fts.ts AS ts,
					events_fts.chunk_offset AS chunkOffset,
					snippet(events_fts, 0, '[', ']', '…', 16) AS snippet,
					bm25(events_fts) AS rank
				FROM events_fts
				JOIN sessions s ON s.file = events_fts.file
				WHERE ${clauses.join(" AND ")}
				ORDER BY ${order}, s.session_id = ? DESC, s.started_at
				LIMIT ?
			`;
			const rows = db.prepare(sql).all(...params, options.sessionId ?? "", limit * MAX_CHUNKS_PER_HIT) as Array<Record<string, unknown>>;
			// Keep the best chunk of each entry, so one long log cannot fill the results, and
			// one copy of an entry that forks share: this session's, or else the oldest.
			const seen = new Set<string>();
			return rows
				.filter((row) => {
					const key = row.entryId && row.ts ? `${row.entryId}/${row.ts}` : `${row.sessionId}/${row.entryId}`;
					return !seen.has(key) && seen.add(key);
				})
				.slice(0, limit);
		};

		const rows = run("AND");
		const fullMatches = rows.length;
		// Fill the remaining places with any-word matches: one old entry that has every
		// word must not hide a newer one that says the same thing differently.
		if (fullMatches < limit && terms.length > 1) {
			const entryKey = (row: Record<string, unknown>) => `${row.sessionId}/${row.entryId}`;
			const found = new Set(rows.map(entryKey));
			const partial = run("OR")
				.filter((row) => !found.has(entryKey(row)))
				.slice(0, limit - fullMatches);
			if (sort !== "relevance") {
				const direction = sort === "oldest" ? 1 : -1;
				partial.sort((a, b) => direction * String(a.ts).localeCompare(String(b.ts)));
			}
			rows.push(...partial);
		}
		return rows.map((row, i) => ({
			sessionId: String(row.sessionId ?? ""),
			sessionName: row.sessionName === null || row.sessionName === undefined ? null : String(row.sessionName),
			cwd: String(row.cwd ?? ""),
			entryId: String(row.entryId ?? ""),
			role: String(row.role ?? ""),
			kind: String(row.kind ?? ""),
			ts: String(row.ts ?? ""),
			offset: Number(row.chunkOffset ?? 0),
			snippet: cleanSnippet(row.snippet),
			partial: i >= fullMatches,
		}));
	}

	list(limitInput?: number): SessionSummary[] {
		const db = this.open();
		const limit = clampInt(limitInput, 10, 1, 50);
		const rows = db
			.prepare(
				`SELECT session_id AS sessionId, name, cwd, started_at AS startedAt, event_count AS eventCount
				 FROM sessions ORDER BY started_at DESC, session_id ASC LIMIT ?`,
			)
			.all(limit) as Array<Record<string, unknown>>;
		return rows.map((row) => ({
			sessionId: String(row.sessionId ?? ""),
			name: row.name === null || row.name === undefined ? null : String(row.name),
			cwd: String(row.cwd ?? ""),
			startedAt: String(row.startedAt ?? ""),
			eventCount: Number(row.eventCount ?? 0),
		}));
	}

	read(options: ReadOptions): ReadResult {
		const db = this.open();
		const sessionQuery = String(options.session ?? "").trim();
		const entryId = String(options.entryId ?? "").trim();
		if (!sessionQuery) throw new Error("session is required");
		if (!entryId) throw new Error("entryId is required");

		const selectExact = db.prepare(
			"SELECT file, session_id AS sessionId, name, cwd, started_at AS startedAt FROM sessions WHERE session_id = ? LIMIT 1",
		);
		let row = selectExact.get(sessionQuery) as SessionRow | undefined;
		if (!row) {
			if (sessionQuery.length < 4) {
				throw new Error(`session prefix "${sessionQuery}" is too short; use at least 4 characters`);
			}
			const escaped = sessionQuery.replace(/[\\%_]/g, "\\$&");
			const matches = db
				.prepare(
					"SELECT file, session_id AS sessionId, name, cwd, started_at AS startedAt FROM sessions WHERE session_id LIKE ? ESCAPE '\\' LIMIT 5",
				)
				.all(`${escaped}%`) as SessionRow[];
			if (matches.length === 0) throw new Error(`no indexed session matches "${sessionQuery}"`);
			if (matches.length > 1) {
				throw new Error(`session prefix "${sessionQuery}" is ambiguous; use more characters`);
			}
			row = matches[0];
		}
		if (!row) throw new Error(`no indexed session matches "${sessionQuery}"`);
		if (!pathInsideRoots(row.file, options.roots)) {
			throw new Error("session file is outside the configured session roots");
		}

		let raw: string;
		try {
			raw = readFileSync(row.file, "utf8");
		} catch {
			throw new Error("session file is no longer readable; run log_search again to reindex");
		}
		const entries: Record<string, unknown>[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			const entry = asRecord(parsed);
			if (entry && typeof entry.type === "string" && entry.type !== "session") entries.push(entry);
		}
		const target = entries.findIndex((entry) => entry.id === entryId);
		if (target < 0) throw new Error(`entry "${entryId}" was not found in session ${row.sessionId}`);

		const offset = clampInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
		// Continuing a long entry: the neighbours were already shown.
		const defaultNeighbours = offset > 0 ? 0 : 1;
		const before = clampInt(options.before, defaultNeighbours, 0, 5);
		const after = clampInt(options.after, defaultNeighbours, 0, 5);
		const start = Math.max(0, target - before);
		const end = Math.min(entries.length - 1, target + after);
		const neighbours = Math.max(1, end - start);
		const out: ReadEntry[] = [];
		for (let i = start; i <= end; i += 1) {
			out.push(
				parseEntryForRead(
					entries[i],
					i === target
						? { offset, maxBytes: READ_TARGET_BYTES, maxLines: READ_TARGET_LINES }
						: {
								offset: 0,
								maxBytes: Math.floor(READ_NEIGHBOUR_BYTES / neighbours),
								maxLines: Math.floor(READ_NEIGHBOUR_LINES / neighbours),
							},
				),
			);
		}
		return {
			sessionId: row.sessionId,
			sessionName: row.name ?? null,
			cwd: row.cwd ?? "",
			requestedEntryId: entryId,
			entries: out,
		};
	}
}
