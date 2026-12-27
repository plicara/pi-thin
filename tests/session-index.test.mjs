import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, unlinkSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
	SessionIndex,
	isDamagedIndex,
	parseSessionFile,
	resolveSessionRoots,
	SEARCH_ROLES,
} from "../src/session-index.ts";

const TS1 = "2026-12-01T10:00:00.000Z";
const TS2 = "2026-12-02T10:00:00.000Z";

function line(value) {
	return JSON.stringify(value);
}

function writeSession(file, { id, cwd, startedAt, name, messages }) {
	const lines = [line({ type: "session", version: 3, id, timestamp: startedAt, cwd })];
	messages.forEach((entry) => {
		if (entry.raw) lines.push(entry.raw);
		else lines.push(line(entry));
	});
	if (name) {
		lines.push(
			line({
				type: "session_info",
				id: `${id}-info`,
				parentId: messages.length > 0 ? messages[messages.length - 1].id : null,
				timestamp: startedAt,
				name,
			}),
		);
	}
	writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

function message(id, parentId, role, content, ts, extra = {}) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: ts,
		message: {
			role,
			content,
			timestamp: Date.parse(ts),
			...extra,
		},
	};
}

test("session index: sync, search, filter, read, list, update, delete", () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-index-"));
	const root = join(base, "sessions");
	const dirA = join(root, "--work-alpha--");
	const dirB = join(root, "--work-beta--");
	mkdirSync(dirA, { recursive: true });
	mkdirSync(dirB, { recursive: true });

	const fileA = join(dirA, "2026-12-01T10-00-00-000Z_sess-alpha-0001.jsonl");
	const fileB = join(dirB, "2026-12-02T10-00-00-000Z_sess-beta-0002.jsonl");

	writeSession(fileA, {
		id: "sess-alpha-0001",
		cwd: "/work/alpha",
		startedAt: TS1,
		name: "Lisbon planning",
		messages: [
			message(
				"e1",
				null,
				"user",
				[{ type: "text", text: "I moved to Lisbon on March 3. The tram up to Alfama is packed." }],
				TS1,
			),
			{
				...message(
					"e2",
					"e1",
					"assistant",
					[
						{ type: "text", text: "Noted: Lisbon, Europe/Lisbon." },
						{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls -la" } },
					],
					"2026-12-01T10:00:01.000Z",
				),
			},
			{
				...message(
					"e3",
					"e2",
					"toolResult",
					[{ type: "text", text: "README.md\nsrc" }],
					"2026-12-01T10:00:02.000Z",
					{ toolCallId: "tc1", toolName: "bash", isError: false },
				),
			},
			{
				type: "compaction",
				id: "e5",
				parentId: "e3",
				timestamp: "2026-12-01T10:01:00.000Z",
				summary: "Goal: plan trip. Constraint: avoid trams after midnight.",
				firstKeptEntryId: "e2",
				tokensBefore: 1234,
			},
			{
				...message(
					"e6",
					"e5",
					"assistant",
					[
						{ type: "thinking", thinking: "hidden reasoning about trams" },
						{ type: "text", text: "Schema v2 uses the new items table." },
					],
					"2026-12-01T10:02:00.000Z",
				),
			},
			{ raw: "{not valid json" },
		],
	});

	writeSession(fileB, {
		id: "sess-beta-0002",
		cwd: "/work/beta",
		startedAt: TS2,
		name: "Memory notes",
		messages: [
			message(
				"b1",
				null,
				"user",
				[{ type: "text", text: "The bitter lesson for agent memory: raw logs win." }],
				TS2,
			),
			message(
				"b2",
				"b1",
				"assistant",
				[{ type: "text", text: "I will remember the schema migration." }],
				"2026-12-02T10:00:01.000Z",
			),
			message(
				"b3",
				"b2",
				"bashExecution",
				undefined,
				"2026-12-02T10:00:02.000Z",
				{ command: "git status", output: "clean", excludeFromContext: false },
			),
			{
				type: "custom_message",
				id: "b4",
				parentId: "b3",
				timestamp: "2026-12-02T10:00:03.000Z",
				customType: "note",
				content: [{ type: "text", text: "Pinned reminder: check schema v2" }],
				display: false,
			},
		],
	});

	const beforeA = readFileSync(fileA);
	const beforeB = readFileSync(fileB);
	const dbPath = join(base, "thin", "index.sqlite");
	const index = new SessionIndex(dbPath);

	try {
		const stats = index.sync([root]);
		assert.equal(stats.files, 2);
		assert.equal(stats.changed, 2);
		assert.equal(stats.removed, 0);

		// Basic search and source metadata.
		const lisbon = index.search({ query: "Lisbon" });
		assert.ok(lisbon.length >= 2);
		const userHit = lisbon.find((hit) => hit.role === "user");
		assert.ok(userHit);
		assert.equal(userHit.sessionId, "sess-alpha-0001");
		assert.equal(userHit.sessionName, "Lisbon planning");
		assert.equal(userHit.cwd, "/work/alpha");
		assert.match(userHit.snippet, /\[Lisbon\]/);

		// Assistant tool calls and tool results are searchable with roles.
		const toolHits = index.search({ query: "README", role: "tool" });
		assert.equal(toolHits.length, 1);
		assert.equal(toolHits[0].role, "tool");
		assert.equal(toolHits[0].kind, "bash");
		const callHits = index.search({ query: "ls -la", role: "assistant" });
		assert.equal(callHits.length, 1);
		assert.match(callHits[0].snippet, /tool call/);

		// Compaction summary is indexed as summary.
		const summaryHits = index.search({ query: "trams", role: "summary" });
		assert.equal(summaryHits.length, 1);
		assert.equal(summaryHits[0].role, "summary");
		assert.equal(summaryHits[0].kind, "compaction");

		// BashExecution and custom_message are indexed.
		const bashHits = index.search({ query: "clean", role: "tool" });
		assert.ok(bashHits.some((hit) => hit.sessionId === "sess-beta-0002"));
		const customHits = index.search({ query: "Pinned reminder", role: "custom" });
		assert.equal(customHits.length, 1);
		assert.equal(customHits[0].kind, "note");

		// Scope filter.
		const betaOnly = index.search({ query: "schema", scope: "cwd", cwd: "/work/beta" });
		assert.ok(betaOnly.length > 0);
		assert.ok(betaOnly.every((hit) => hit.cwd === "/work/beta"));
		const alphaTrip = index.search({ query: "Lisbon", scope: "cwd", cwd: "/work/beta" });
		assert.equal(alphaTrip.length, 0);

		// AND fallback to OR when no all-terms match.
		const fallback = index.search({ query: "Lisbon nonexistentword" });
		assert.ok(fallback.length > 0);

		// FTS operators in user text are quoted, not injected; bad symbols throw a friendly error.
		const injection = index.search({ query: '"; DROP TABLE sessions; --' });
		assert.ok(Array.isArray(injection));
		assert.ok(index.list(10).length === 2, "sessions table must still exist");
		assert.throws(() => index.search({ query: "!!!" }), /searchable|query/);
		assert.throws(() => index.search({ query: "schema", role: "bogus" }), /role must be one of/);

		// List newest first.
		const sessions = index.list(10);
		assert.deepEqual(
			sessions.map((s) => s.sessionId),
			["sess-beta-0002", "sess-alpha-0001"],
		);
		assert.equal(sessions[0].name, "Memory notes");
		assert.ok(sessions[0].eventCount >= 3);

		// Read: full raw entry plus neighbours, by exact id or unique prefix.
		const readA = index.read({
			session: "sess-alpha-0001",
			entryId: "e1",
			before: 0,
			after: 1,
			roots: [root],
		});
		assert.deepEqual(readA.entries.map((e) => e.id), ["e1", "e2"]);
		assert.match(readA.entries[0].text, /I moved to Lisbon/);
		assert.match(readA.entries[1].text, /\[tool call\] bash/);
		assert.match(readA.entries[1].text, /Noted: Lisbon/);

		const readByPrefix = index.read({
			session: "sess-beta",
			entryId: "b1",
			before: 0,
			after: 0,
			roots: [root],
		});
		assert.equal(readByPrefix.sessionId, "sess-beta-0002");

		assert.throws(
			() => index.read({ session: "ses", entryId: "b1", roots: [root] }),
			/too short/,
		);
		assert.throws(
			() => index.read({ session: "sess-", entryId: "b1", roots: [root] }),
			/ambiguous/,
		);
		assert.throws(
			() => index.read({ session: "sess-beta-0002", entryId: "missing", roots: [root] }),
			/not found/,
		);
		assert.throws(
			() => index.read({ session: "sess-beta-0002", entryId: "b1", roots: [] }),
			/outside the configured session roots/,
		);

		// Untouched raw log.
		assert.deepEqual(readFileSync(fileA), beforeA);
		assert.deepEqual(readFileSync(fileB), beforeB);

		// Incremental update after append (size changes).
		appendFileSync(
			fileA,
			`${line(message("e7", "e6", "user", [{ type: "text", text: "Tram 28 to Alfama at noon." }], "2026-12-01T11:00:00.000Z"))}\n`,
			"utf8",
		);
		const updated = index.sync([root]);
		assert.equal(updated.changed, 1);
		assert.equal(updated.removed, 0);
		const noon = index.search({ query: "Alfama noon" });
		assert.ok(noon.some((hit) => hit.entryId === "e7"));

		// Unchanged files are not reindexed.
		const again = index.sync([root]);
		assert.equal(again.changed, 0);

		// Delete a session file -> removed from index.
		unlinkSync(fileB);
		const afterDelete = index.sync([root]);
		assert.equal(afterDelete.removed, 1);
		const listed = index.list(10);
		assert.deepEqual(listed.map((s) => s.sessionId), ["sess-alpha-0001"]);
		const rawLogs = index.search({ query: "raw logs" });
		assert.equal(rawLogs.length, 0);

		// parseSessionFile skips malformed lines and keeps metadata.
		const parsed = parseSessionFile(fileA);
		assert.equal(parsed.sessionId, "sess-alpha-0001");
		assert.equal(parsed.name, "Lisbon planning");
		assert.ok(parsed.events.length >= 5);
		assert.deepEqual(SEARCH_ROLES, ["user", "assistant", "tool", "summary", "custom"]);
	} finally {
		index.close();
		rmSync(base, { recursive: true, force: true });
	}
});

function withIndex(messages, run) {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-index-"));
	const root = join(base, "sessions");
	mkdirSync(root, { recursive: true });
	writeSession(join(root, "s.jsonl"), { id: "sess-one", cwd: "/work", startedAt: TS1, messages });
	const index = new SessionIndex(join(base, "index.sqlite"));
	try {
		index.sync([root]);
		run(index, root, base);
	} finally {
		index.close();
		rmSync(base, { recursive: true, force: true });
	}
}

const toolCall = (name, args) => ({ type: "toolCall", id: "tc", name, arguments: args });

test("long tool calls are searchable and readable in full", () => {
	const command = `cat > app.py <<'EOF'\n${"x = 1\n".repeat(500)}ZEBRAMARKER = 42\nEOF`;
	const edits = [{ oldText: "a", newText: "first\nQUOKKAMARKER" }];
	withIndex(
		[
			message("a1", null, "assistant", [toolCall("bash", { command })], TS1),
			message("a2", "a1", "assistant", [toolCall("edit", { path: "a.ts", edits })], TS1),
		],
		(index, root) => {
			// The marker follows a line break, so it also covers JSON-escaped newlines.
			assert.deepEqual(index.search({ query: "ZEBRAMARKER" }).map((hit) => hit.entryId), ["a1"]);
			assert.deepEqual(index.search({ query: "QUOKKAMARKER" }).map((hit) => hit.entryId), ["a2"]);
			const { entries } = index.read({ session: "sess-one", entryId: "a1", roots: [root] });
			assert.ok(entries[0].text.includes(command));
			assert.equal(entries[0].nextOffset, null);
		},
	);
});

test("search does not find pi-thin's own tool traffic, but log_read still shows it", () => {
	withIndex(
		[
			message("u1", null, "user", "The quokka deploy window is Tuesday at noon, after the finance batch job.", TS1),
			message("q1", "u1", "assistant", [toolCall("log_search", { query: "quokka deploy window" })], TS1),
			message("q2", "q1", "toolResult", [{ type: "text", text: "quokka deploy window" }], TS1, { toolName: "log_search" }),
			message(
				"q3",
				"q2",
				"assistant",
				[{ type: "text", text: "Checking quokka notes." }, toolCall("log_read", { session: "hiddenarg" }), toolCall("bash", { command: "ls" })],
				TS1,
			),
		],
		(index, root) => {
			assert.deepEqual(index.search({ query: "quokka deploy window" }).map((hit) => hit.entryId), ["u1", "q3"]);
			assert.deepEqual(index.search({ query: "checking quokka" }).map((hit) => hit.entryId), ["q3", "u1"]);
			assert.equal(index.search({ query: "hiddenarg" }).length, 0);
			const { entries } = index.read({ session: "sess-one", entryId: "q1", roots: [root] });
			assert.match(entries[1].text, /\[tool call\] log_search: query: quokka/);
		},
	);
});

test("log_read stays within Pi's output limit and long entries can be paged", () => {
	const huge = Array.from({ length: 20_000 }, (_, i) => `line ${i} é😀`).join("\n");
	const blankLines = "\n".repeat(5_000);
	const entry = (id, text) => message(id, null, "toolResult", [{ type: "text", text }], TS1, { toolName: "bash" });
	withIndex(
		[...Array.from({ length: 11 }, (_, i) => entry(`h${i}`, huge)), entry("lines", `a${blankLines}b`)],
		(index, root) => {
			const read = (options) => index.read({ session: "sess-one", roots: [root], ...options }).entries;
			for (const options of [{ entryId: "h5" }, { entryId: "h5", before: 5, after: 5 }, { entryId: "lines", before: 5 }]) {
				const text = read(options).map((e) => e.text).join("\n");
				assert.ok(Buffer.byteLength(text) < 48_000, `${Buffer.byteLength(text)} bytes`);
				assert.ok(text.split("\n").length < 1_900, `${text.split("\n").length} lines`);
			}

			let joined = "";
			let offset = 0;
			while (offset !== null) {
				const page = read({ entryId: "h5", offset, before: 0, after: 0 });
				joined += page[0].text;
				offset = page[0].nextOffset;
			}
			assert.equal(joined, `[tool result: bash]\n${huge}`);
			assert.equal(read({ entryId: "h5", offset: 100 }).length, 1, "continuing skips neighbours by default");
			assert.throws(() => read({ entryId: "h5", offset: 10_000_000 }), /past the end/);
		},
	);
});

test("matches deep inside a long entry are found once, with an offset log_read accepts", () => {
	const filler = Array.from({ length: 6_000 }, (_, i) => `2026-12-08 INFO shard ${i % 64} ok`);
	filler[5_000] = "ERROR checksum mismatch on shard 37";
	withIndex(
		[
			message("r1", null, "toolResult", [{ type: "text", text: filler.join("\n") }], TS1, { toolName: "bash" }),
			message("u1", "r1", "user", "Which shard was it?", TS1),
		],
		(index, root) => {
			const [hit] = index.search({ query: "checksum mismatch" });
			assert.equal(hit.entryId, "r1");
			assert.ok(hit.offset > 100_000);
			const { entries } = index.read({ session: "sess-one", entryId: "r1", offset: hit.offset, roots: [root] });
			assert.match(entries[0].text, /checksum mismatch on shard 37/);
			assert.deepEqual(index.search({ query: "shard", limit: 5 }).map((h) => h.entryId).sort(), ["r1", "u1"]);
		},
	);
});

test("partial matches fill the places that full matches leave", () => {
	const user = (id, text, ts) => message(id, null, "user", text, ts);
	withIndex(
		[
			user("aug", "Doing yoga twice a week helps with my anxiety", TS1),
			user("nov", "I now go to yoga classes three times a week", TS2),
			user("other", "The build is green", TS2),
		],
		(index) => {
			const ids = (options) => index.search(options).map((hit) => `${hit.entryId}${hit.partial ? " partial" : ""}`);
			assert.deepEqual(ids({ query: "yoga anxiety" }), ["aug", "nov partial"]);
			assert.deepEqual(ids({ query: "yoga anxiety", sort: "newest" }), ["aug", "nov partial"], "full matches stay first");
			assert.deepEqual(ids({ query: "yoga anxiety", limit: 1 }), ["aug"]);
			assert.deepEqual(ids({ query: "yoga missingword", sort: "oldest" }), ["aug partial", "nov partial"]);
			assert.deepEqual(ids({ query: "yoga", sort: "oldest" }), ["aug", "nov"]);
		},
	);
});

test("search filters by local date and can sort by date", () => {
	const at = (day, hour) => new Date(2026, 11, day, hour).toISOString();
	const user = (id, text, ts) => message(id, null, "user", text, ts);
	withIndex(
		[user("d8", "plan idea", at(8, 23)), user("d9", "plan plan plan", at(9, 0)), user("d10", "plan idea again", at(10, 12))],
		(index) => {
			const ids = (options) => index.search({ query: "plan", ...options }).map((hit) => hit.entryId);
			assert.deepEqual(ids({ sort: "oldest" }), ["d8", "d9", "d10"]);
			assert.deepEqual(ids({ sort: "newest", limit: 2 }), ["d10", "d9"]);
			assert.deepEqual(ids({ since: "2026-12-09", sort: "oldest" }), ["d9", "d10"]);
			assert.deepEqual(ids({ until: "2026-12-09", sort: "oldest" }), ["d8", "d9"]);
			assert.deepEqual(ids({ since: "2026-12-08", until: "2026-12-08" }), ["d8"]);
			assert.deepEqual(ids({ query: "idea missingword", sort: "newest" }), ["d10", "d8"], "any-word fallback is sorted too");
			assert.throws(() => ids({ since: "last week" }), /since must be a date/);
			assert.throws(() => ids({ until: "2026-02-31" }), /until must be a date/);
		},
	);
});

test("an index from an older version is rebuilt", () => {
	withIndex([message("u1", null, "user", "wombat", TS1)], (index, root, base) => {
		index.close();
		const db = new DatabaseSync(join(base, "index.sqlite"));
		db.exec("DELETE FROM events_fts; PRAGMA user_version = 0;");
		db.close();
		assert.equal(index.sync([root]).changed, 1);
		assert.equal(index.search({ query: "wombat" }).length, 1);
		index.close();
		assert.equal(index.sync([root]).changed, 0, "a current index is kept");
	});
});

test("resolveSessionRoots includes agent, explicit, env, and current session locations", () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-roots-"));
	const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
	try {
		process.env.PI_CODING_AGENT_SESSION_DIR = join(base, "env-sessions");
		const roots = resolveSessionRoots({
			agentDir: join(base, "agent"),
			cwd: "/work/project",
			sessionDir: "./custom-sessions",
			currentSessionFile: join(base, "agent", "sessions", "--work--", "s.jsonl"),
		});
		assert.ok(roots.includes(join(base, "agent", "sessions")));
		assert.ok(roots.includes(join("/work/project", "custom-sessions")));
		assert.ok(roots.includes(join(base, "env-sessions")));
		assert.ok(roots.includes(join(base, "agent", "sessions", "--work--")));
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
		else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
		rmSync(base, { recursive: true, force: true });
	}
});

test("a damaged index is recognized and can be rebuilt", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-thin-damaged-"));
	try {
		writeSession(join(dir, "a.jsonl"), { id: "sess-a", cwd: "/w", startedAt: TS1, messages: [message("u1", null, "user", "quokka", TS1)] });
		writeFileSync(join(dir, "index.sqlite"), "not a database ".repeat(400));
		const index = new SessionIndex(join(dir, "index.sqlite"));
		let error;
		try {
			index.sync([dir]);
		} catch (caught) {
			error = caught;
		}
		assert.ok(isDamagedIndex(error));
		assert.ok(!isDamagedIndex(new Error("anything else")));
		index.reset();
		index.sync([dir]);
		assert.equal(index.search({ query: "quokka" }).length, 1);
		index.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a second index object reuses work already done by the first", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-thin-shared-"));
	try {
		writeSession(join(dir, "a.jsonl"), { id: "sess-a", cwd: "/w", startedAt: TS1, messages: [message("u1", null, "user", "quokka", TS1)] });
		const [first, second] = [1, 2].map(() => new SessionIndex(join(dir, "index.sqlite")));
		assert.equal(first.sync([dir]).changed, 1);
		assert.equal(second.sync([dir]).changed, 0);
		assert.equal(second.search({ query: "quokka" }).length, 1);
		first.close();
		second.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("entries shared by forks are found once, and hidden once they are in context", () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-forks-"));
	const root = join(base, "sessions");
	mkdirSync(root);
	const shared = [message("q1", null, "user", "why zebrafish retry", TS1), message("a1", "q1", "assistant", "because of zebrafish timeouts", TS1)];
	const session = (id, startedAt, messages) => writeSession(join(root, `${id}.jsonl`), { id, cwd: "/work", startedAt, messages });
	// File names sort the other way round, so the order below comes from the start times.
	session("z-parent", TS1, shared);
	session("b-fork", TS2, shared);
	session("a-fork", "2026-12-03T10:00:00.000Z", [...shared, message("q2", "a1", "user", "zebrafish again", TS2)]);
	// Same short id, but written at another time: a different entry.
	session("unrelated", TS2, [message("a1", null, "user", "a zebrafish elsewhere", TS2)]);

	const index = new SessionIndex(join(base, "index.sqlite"));
	index.sync([root]);
	const found = (options) => index.search({ query: "zebrafish", ...options }).map((hit) => `${hit.sessionId}/${hit.entryId}`).sort();

	assert.deepEqual(found({}), ["a-fork/q2", "unrelated/a1", "z-parent/a1", "z-parent/q1"], "one copy each, from the original");
	assert.deepEqual(found({ sessionId: "b-fork" }), ["a-fork/q2", "b-fork/a1", "b-fork/q1", "unrelated/a1"], "the current session's copy wins");
	assert.deepEqual(found({ sessionId: "b-fork", exclude: [{ id: "q1", ts: TS1 }, { id: "a1", ts: TS1 }] }), ["a-fork/q2", "unrelated/a1"]);
	assert.deepEqual(found({ sessionId: "b-fork", scope: "session" }), ["b-fork/a1", "b-fork/q1"]);
	index.close();
	rmSync(base, { recursive: true });
});
