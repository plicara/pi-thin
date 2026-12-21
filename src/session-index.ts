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
	statSync,
} from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const SEARCH_ROLES = ["user", "assistant", "tool", "summary", "custom"] as const;
export type SearchRole = (typeof SEARCH_ROLES)[number];

export const MAX_INDEXED_EVENT_CHARS = 50_000;
const MAX_READ_ENTRY_CHARS = 40_000;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 25;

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
	snippet: string;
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
	scope?: "all" | "cwd";
	cwd?: string;
	role?: string;
}

export interface ReadOptions {
	session: string;
	entryId: string;
	before?: number;
	after?: number;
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

function toolCallsFromContent(content: unknown): string[] {
	if (!Array.isArray(content)) return [];
	const calls: string[] = [];
	for (const item of content) {
		const part = asRecord(item);
		if (!part) continue;
		if (part.type !== "toolCall" && part.type !== "tool_use") continue;
		const name = typeof part.name === "string" ? part.name : "tool";
		let args = part.arguments ?? part.input ?? part.args ?? {};
		let argText: string;
		try {
			argText = JSON.stringify(args);
		} catch {
			argText = String(args);
		}
		if (argText.length > 600) argText = `${argText.slice(0, 600)}…`;
		calls.push(`[tool call] ${name}: ${argText}`);
	}
	return calls;
}

function capIndexedText(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= MAX_INDEXED_EVENT_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_INDEXED_EVENT_CHARS)}\n…[index capped at ${MAX_INDEXED_EVENT_CHARS} chars; raw log unchanged]`;
}

function isRole(value: string): value is SearchRole {
	return ROLE_SET.has(value);
}

/** Convert one session entry into a searchable event, or null if not conversational. */
function extractEntryEvent(entry: Record<string, unknown>): IndexedEvent | null {
	const entryId = typeof entry.id === "string" ? entry.id : "";
	const ts = typeof entry.timestamp === "string" ? entry.timestamp : "";
	const type = entry.type;

	if (type === "message") {
		const message = asRecord(entry.message);
		if (!message) return null;
		const role = typeof message.role === "string" ? message.role : "";
		if (role === "system") return null;
		if (role === "user") {
			const text = capIndexedText(textFromContent(message.content));
			if (!text) return null;
			return { entryId, role: "user", kind: "message", ts, text };
		}
		if (role === "assistant") {
			const blocks: string[] = [];
			const text = textFromContent(message.content).trim();
			if (text) blocks.push(text);
			blocks.push(...toolCallsFromContent(message.content));
			const joined = capIndexedText(blocks.join("\n"));
			if (!joined) return null;
			return { entryId, role: "assistant", kind: "message", ts, text: joined };
		}
		if (role === "toolResult") {
			const text = capIndexedText(textFromContent(message.content));
			if (!text) return null;
			const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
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
			const text = capIndexedText([command ? `$ ${command}` : "", output].filter(Boolean).join("\n"));
			if (!text) return null;
			return { entryId, role: "tool", kind: "bash", ts, text };
		}
		if (role === "custom") {
			const text = capIndexedText(textFromContent(message.content));
			if (!text) return null;
			return { entryId, role: "custom", kind: "message", ts, text };
		}
		return null;
	}

	if (type === "compaction" || type === "branch_summary") {
		const summary = typeof entry.summary === "string" ? entry.summary : "";
		const text = capIndexedText(summary);
		if (!text) return null;
		return { entryId, role: "summary", kind: type, ts, text };
	}

	if (type === "custom_message") {
		const text = capIndexedText(textFromContent(entry.content));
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
		const event = extractEntryEvent(entry);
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

function parseEntryForRead(entry: Record<string, unknown>): ReadEntry {
	const event = extractEntryEvent(entry);
	if (event) {
		let text = event.text;
		if (text.length > MAX_READ_ENTRY_CHARS) {
			text = `${text.slice(0, MAX_READ_ENTRY_CHARS)}\n…[truncated at ${MAX_READ_ENTRY_CHARS} chars; raw log on disk is untouched]`;
		}
		return {
			id: event.entryId,
			type: typeof entry.type === "string" ? entry.type : "unknown",
			role: event.role,
			kind: event.kind,
			timestamp: event.ts,
			text,
		};
	}
	const id = typeof entry.id === "string" ? entry.id : "";
	const type = typeof entry.type === "string" ? entry.type : "unknown";
	let text = `[${type} entry]`;
	if (type === "custom" && typeof entry.customType === "string") text = `[custom: ${entry.customType}]`;
	if (type === "system") text = "[system prompt state]";
	return {
		id,
		type,
		role: "meta",
		kind: type,
		timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
		text,
	};
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
	return Math.min(max, Math.max(min, n));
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
			db.exec("PRAGMA journal_mode = WAL");
			db.exec("PRAGMA synchronous = NORMAL");
			db.exec("PRAGMA busy_timeout = 3000");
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
					tokenize = 'porter unicode61'
				);
			`);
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

	/** Incrementally index changed session files and drop vanished ones. */
	sync(roots: string[]): SyncStats {
		const db = this.open();
		const files = discoverSessionFiles(roots);
		const discovered = new Set(files);
		const existingRows = db.prepare("SELECT file, mtime_ms, size FROM sessions").all() as Array<{
			file: string;
			mtime_ms: number;
			size: number;
		}>;
		const known = new Map(existingRows.map((row) => [row.file, row]));

		const stats: SyncStats = { files: files.length, changed: 0, removed: 0, events: 0 };
		const insertSession = db.prepare(
			"INSERT INTO sessions (file, session_id, cwd, name, started_at, mtime_ms, size, event_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const insertEvent = db.prepare(
			"INSERT INTO events_fts (text, file, session_id, entry_id, role, kind, ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);

		for (const file of files) {
			let stat;
			try {
				stat = statSync(file);
			} catch {
				continue;
			}
			const prev = known.get(file);
			if (prev && prev.size === stat.size && Math.abs(prev.mtime_ms - stat.mtimeMs) < 1) {
				continue;
			}
			const parsed = parseSessionFile(file);
			if (!parsed) {
				// A previously indexed file that no longer parses should not leave stale
				// results behind. The file itself is never touched.
				if (prev) {
					db.exec("BEGIN IMMEDIATE");
					try {
						db.prepare("DELETE FROM events_fts WHERE file = ?").run(file);
						db.prepare("DELETE FROM sessions WHERE file = ?").run(file);
						db.exec("COMMIT");
					} catch (error) {
						try {
							db.exec("ROLLBACK");
						} catch {
							// Ignore rollback errors.
						}
						throw error;
					}
				}
				continue;
			}

			db.exec("BEGIN IMMEDIATE");
			try {
				db.prepare("DELETE FROM events_fts WHERE file = ?").run(file);
				db.prepare("DELETE FROM sessions WHERE file = ?").run(file);
				insertSession.run(
					file,
					parsed.sessionId,
					parsed.cwd,
					parsed.name,
					parsed.startedAt,
					stat.mtimeMs,
					stat.size,
					parsed.events.length,
				);
				for (const event of parsed.events) {
					insertEvent.run(
						event.text,
						file,
						parsed.sessionId,
						event.entryId,
						event.role,
						event.kind,
						event.ts,
					);
				}
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Ignore rollback errors.
				}
				throw error;
			}
			stats.changed += 1;
			stats.events += parsed.events.length;
		}

		for (const row of existingRows) {
			if (discovered.has(row.file)) continue;
			db.exec("BEGIN IMMEDIATE");
			try {
				db.prepare("DELETE FROM events_fts WHERE file = ?").run(row.file);
				db.prepare("DELETE FROM sessions WHERE file = ?").run(row.file);
				db.exec("COMMIT");
			} catch (error) {
				try {
					db.exec("ROLLBACK");
				} catch {
					// Ignore rollback errors.
				}
				throw error;
			}
			stats.removed += 1;
		}

		return stats;
	}

	search(options: SearchOptions): SearchHit[] {
		const db = this.open();
		const terms = queryTerms(String(options.query ?? ""));
		if (terms.length === 0) throw new Error("query must contain at least one word or number");
		const limit = clampInt(options.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
		const scope = options.scope === "cwd" ? "cwd" : "all";
		if (options.role !== undefined && !isRole(options.role)) {
			throw new Error(`role must be one of: ${SEARCH_ROLES.join(", ")}`);
		}
		const role = options.role;
		const cwd = options.cwd ?? "";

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
					snippet(events_fts, 0, '[', ']', '…', 16) AS snippet,
					bm25(events_fts) AS rank
				FROM events_fts
				JOIN sessions s ON s.file = events_fts.file
				WHERE ${clauses.join(" AND ")}
				ORDER BY rank
				LIMIT ?
			`;
			return db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
		};

		let rows = run("AND");
		if (rows.length === 0 && terms.length > 1) rows = run("OR");
		return rows.map((row) => ({
			sessionId: String(row.sessionId ?? ""),
			sessionName: row.sessionName === null || row.sessionName === undefined ? null : String(row.sessionName),
			cwd: String(row.cwd ?? ""),
			entryId: String(row.entryId ?? ""),
			role: String(row.role ?? ""),
			kind: String(row.kind ?? ""),
			ts: String(row.ts ?? ""),
			snippet: cleanSnippet(row.snippet),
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

		const before = clampInt(options.before, 1, 0, 5);
		const after = clampInt(options.after, 1, 0, 5);
		const start = Math.max(0, target - before);
		const end = Math.min(entries.length - 1, target + after);
		const out: ReadEntry[] = [];
		for (let i = start; i <= end; i += 1) out.push(parseEntryForRead(entries[i]));
		return {
			sessionId: row.sessionId,
			sessionName: row.name ?? null,
			cwd: row.cwd ?? "",
			requestedEntryId: entryId,
			entries: out,
		};
	}
}
