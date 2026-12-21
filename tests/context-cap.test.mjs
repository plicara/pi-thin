import test from "node:test";
import assert from "node:assert/strict";

import { LOG_NOTE, buildCompaction, parseTokenLimit } from "../src/context-cap.ts";
import thinExtension from "../src/index.ts";

test("token limits accept plain and k-suffixed counts only", () => {
	assert.equal(parseTokenLimit("400000"), 400_000);
	assert.equal(parseTokenLimit(" 250K "), 250_000);
	for (const bad of [undefined, "", "0", "-5", "lots", "1.5k", true]) assert.equal(parseTokenLimit(bad), null, String(bad));
});

const message = (id, role = "user") => ({ type: "message", id, message: { role, content: id } });
const project = (entries) => entries.map((entry) => ({ sourceEntry: entry, messages: entry.message ? [entry.message] : [] }));

function setup(branch, cutIndex) {
	const calls = [];
	const host = {
		findCutPoint: (_entries, start, end) => {
			calls.push({ start, end });
			return { firstKeptEntryIndex: cutIndex };
		},
		generateSummaryWithUsage: async (...args) => {
			calls.push({ messages: args[0].map((m) => m.content), previousSummary: args[7] });
			return { text: "SUMMARY", usage: { input: 1 } };
		},
	};
	return { calls, host, ctx: { model: { id: "m" }, sessionManager: { getBranch: () => branch } } };
}

test("the first compaction summarizes everything before the cut", async () => {
	const branch = [message("sys", "system"), message("a"), message("b"), message("c")];
	const { calls, host, ctx } = setup(branch, 3);
	const draft = await buildCompaction(ctx, project(branch), host);
	assert.deepEqual(calls, [{ start: 0, end: 4 }, { messages: ["a", "b"], previousSummary: undefined }]);
	assert.equal(draft.firstKeptEntryId, "c");
	assert.equal(draft.summary, `SUMMARY\n\n${LOG_NOTE}`);
});

test("a later compaction starts at the kept messages and builds on the last summary", async () => {
	const compaction = { type: "compaction", id: "k", summary: `OLD\n\n${LOG_NOTE}`, firstKeptEntryId: "b" };
	const branch = [message("a"), message("b"), compaction, message("c"), message("d")];
	const visible = [{ sourceEntry: compaction, messages: [{ role: "compactionSummary", content: "OLD" }] }, ...project([branch[1], branch[3], branch[4]])];
	const { calls, host, ctx } = setup(branch, 4);
	const draft = await buildCompaction(ctx, visible, host);
	assert.deepEqual(calls, [{ start: 1, end: 5 }, { messages: ["b", "c"], previousSummary: "OLD" }]);
	assert.equal(draft.firstKeptEntryId, "d");
});

test("nothing older than the kept messages means no compaction", async () => {
	const branch = [message("a"), message("b")];
	const { host, ctx } = setup(branch, 0);
	assert.equal(await buildCompaction(ctx, project(branch), host), null);
});

test("the limit applies only in thin mode, past the limit, after a completed turn", async () => {
	const run = async ({ thin = true, limit, tokens, outcome = "completed", entries = [] }) => {
		const handlers = {};
		const notes = [];
		const pi = {
			on: (name, handler) => (handlers[name] = handler),
			registerTool() {},
			registerCommand() {},
			registerFlag() {},
			getFlag: (name) => ({ thin, "thin-context": limit })[name],
			getActiveTools: () => ["bash"],
			setActiveTools() {},
			appendEntry() {},
		};
		thinExtension(pi);
		const ctx = {
			hasUI: true,
			ui: { notify: (text) => notes.push(text), setStatus() {} },
			getContextUsage: () => ({ tokens, contextWindow: 1_000_000 }),
			// Without a model buildCompaction stops early; reading it shows it was reached.
			get model() {
				notes.push("REACHED");
				return undefined;
			},
			sessionManager: { getBranch: () => [] },
		};
		await handlers.session_start({}, ctx);
		await handlers.turn_end({ outcome, entries, context: { contextEntries: [] } }, ctx);
		return notes;
	};
	assert.ok((await run({ tokens: 400_001 })).includes("REACHED"));
	assert.ok(!(await run({ tokens: 400_000 })).includes("REACHED"));
	assert.ok((await run({ tokens: 30_001, limit: "30k" })).includes("REACHED"));
	assert.ok(!(await run({ tokens: 900_000, thin: false })).includes("REACHED"));
	assert.ok(!(await run({ tokens: null })).includes("REACHED"));
	assert.ok(!(await run({ tokens: 900_000, outcome: "aborted" })).includes("REACHED"));
	assert.ok(!(await run({ tokens: 900_000, entries: [{ type: "compaction" }] })).includes("REACHED"));
	const bad = await run({ tokens: 400_001, limit: "lots" });
	assert.ok(bad.includes("REACHED") && bad.some((note) => /using 400,000/.test(note)));
});
