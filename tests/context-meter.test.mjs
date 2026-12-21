import test from "node:test";
import assert from "node:assert/strict";

import { formatContextStatus, formatDuration, formatInt, summarizeBranch } from "../src/context-meter.ts";

const T0 = "2026-12-20T10:00:00.000Z";
const T1 = "2026-12-20T10:01:00.000Z";

function assistant(id, ts, usage) {
	return { type: "message", id, parentId: null, timestamp: ts, message: { role: "assistant", content: [], usage, timestamp: Date.parse(ts) } };
}

function usage(input, output, cacheRead, cacheWrite, total) {
	return { input, output, cacheRead, cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } };
}

test("summarizeBranch sums usage across messages, compactions, and usage entries", () => {
	const branch = [
		{ type: "message", id: "u1", parentId: null, timestamp: T0, message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.parse(T0) } },
		assistant("a1", T1, usage(1000, 200, 500, 100, 0.0123)),
		{ type: "compaction", id: "c1", parentId: "a1", timestamp: "2026-12-20T10:02:00.000Z", summary: "s", firstKeptEntryId: "a1", tokensBefore: 100, usage: usage(300, 50, 0, 0, 0.002) },
		{ type: "branch_summary", id: "b1", parentId: "c1", timestamp: "2026-12-20T10:03:00.000Z", fromId: "a1", summary: "b", usage: usage(100, 10, 0, 0, 0.0001) },
		{ type: "usage", id: "us1", parentId: "b1", timestamp: "2026-12-20T10:04:00.000Z", kind: "cache_warm", usage: usage(50, 0, 1000, 0, 0.0005) },
		{ type: "message", id: "x", parentId: "us1", timestamp: "2026-12-20T10:05:00.000Z", message: { role: "assistant", content: [], timestamp: 1 } },
		{ type: "message", id: "bad", parentId: "x", timestamp: "not-a-date" },
		null,
	];
	const totals = summarizeBranch(branch);
	assert.equal(totals.input, 1000 + 300 + 100 + 50);
	assert.equal(totals.output, 200 + 50 + 10);
	assert.equal(totals.cacheRead, 500 + 1000);
	assert.equal(totals.cacheWrite, 100);
	assert.ok(Math.abs(totals.costUsd - (0.0123 + 0.002 + 0.0001 + 0.0005)) < 1e-12);
	assert.equal(totals.assistantMessages, 2);
	assert.equal(totals.firstTimestampMs, Date.parse(T0));

	assert.deepEqual(summarizeBranch(undefined), {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		costUsd: 0,
		assistantMessages: 0,
		firstTimestampMs: null,
	});
});

test("formatContextStatus reports tokens, window, percent, totals, elapsed, model, and session", () => {
	const totals = {
		input: 1000,
		output: 200,
		cacheRead: 500,
		cacheWrite: 100,
		costUsd: 0.01234,
		assistantMessages: 2,
		firstTimestampMs: Date.parse(T0),
	};
	const text = formatContextStatus({
		usage: { tokens: 5000, contextWindow: 100000, percent: 5 },
		totals,
		modelLabel: "provider/model-x",
		sessionId: "sess-1",
		cwd: "/work/project",
		nowMs: Date.parse(T1),
	});
	assert.match(text, /Context: 5,000 \/ 100,000 tokens \(5\.0%\)/);
	assert.match(text, /input 1,000/);
	assert.match(text, /output 200/);
	assert.match(text, /cache read 500/);
	assert.match(text, /cache write 100/);
	assert.match(text, /\$0\.0123/);
	assert.match(text, /Assistant messages: 2/);
	assert.match(text, /elapsed: 1m 0s/);
	assert.match(text, /Model: provider\/model-x/);
	assert.match(text, /session: sess-1/);
	assert.match(text, /CWD: \/work\/project/);
});

test("formatContextStatus handles unknown tokens and missing usage", () => {
	const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, assistantMessages: 0, firstTimestampMs: null };
	const text = formatContextStatus({
		usage: { tokens: null, contextWindow: 128000, percent: null },
		totals,
		modelLabel: null,
		sessionId: null,
		cwd: "/work",
	});
	assert.match(text, /Context: tokens unknown \/ 128,000 window/);
	assert.match(text, /Model: unknown/);
	assert.match(text, /elapsed: unknown/);
	const noUsage = formatContextStatus({ usage: undefined, totals, modelLabel: null, sessionId: null, cwd: "/work" });
	assert.match(noUsage, /Context: tokens unknown \/ 0 window/);
});

test("formatting helpers", () => {
	assert.equal(formatInt(1234567), "1,234,567");
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(59_400), "59s");
	assert.equal(formatDuration(60_000), "1m 0s");
	assert.equal(formatDuration(3_661_000), "1h 1m 1s");
});
