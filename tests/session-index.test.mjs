import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, unlinkSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	SessionIndex,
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
