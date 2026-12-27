import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import thinExtension from "../src/index.ts";
import { THIN_MODE_CUSTOM_TYPE, THIN_TOOL_NAMES } from "../src/thin-mode.ts";

const T0 = "2026-12-20T10:00:00.000Z";

function line(value) {
	return JSON.stringify(value);
}

function makeFixture(base) {
	const agentDir = join(base, "agent");
	const roots = join(agentDir, "sessions");
	const dir = join(roots, "--work-smoke--");
	mkdirSync(dir, { recursive: true });
	const sessionFile = join(dir, "2026-12-20T10-00-00-000Z_sess-smoke-0003.jsonl");
	const lines = [
		line({ type: "session", version: 3, id: "sess-smoke-0003", timestamp: T0, cwd: "/work/smoke" }),
		line({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: T0,
			message: {
				role: "user",
				content: [{ type: "text", text: "I moved to Lisbon and lost my keys." }],
				timestamp: Date.parse(T0),
			},
		}),
		line({
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-12-20T10:00:01.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Noted Lisbon." },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
				],
				timestamp: Date.parse("2026-12-20T10:00:01.000Z"),
			},
		}),
		line({
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-12-20T10:00:02.000Z",
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "bash",
				content: [{ type: "text", text: "file-a\nfile-b" }],
				isError: false,
				timestamp: Date.parse("2026-12-20T10:00:02.000Z"),
			},
		}),
		line({
			type: "compaction",
			id: "c1",
			parentId: "e3",
			timestamp: "2026-12-20T10:00:03.000Z",
			summary: "Goal: find the keys. Constraint: avoid trams after midnight.",
			firstKeptEntryId: "e2",
			tokensBefore: 100,
		}),
		line({
			type: "session_info",
			id: "n1",
			parentId: "c1",
			timestamp: "2026-12-20T10:00:04.000Z",
			name: "Smoke fixture",
		}),
	];
	writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
	return { agentDir, roots, sessionFile };
}

function makeMockPi({ flag = false, limit, settings = {}, active = ["read", "bash", "edit", "write"] } = {}) {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	const flags = new Map();
	const branch = [];
	let activeTools = [...active];

	const pi = {
		on(name, handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		registerFlag(name, def) {
			flags.set(name, def);
		},
		getFlag(name) {
			return { thin: flag, "thin-context": limit }[name];
		},
		getSettings() {
			return settings;
		},
		getActiveTools() {
			return [...activeTools];
		},
		setActiveTools(names) {
			const known = new Set(["read", "bash", "edit", "write", ...tools.keys()]);
			const next = [];
			for (const name of names) {
				if (known.has(name) && !next.includes(name)) next.push(name);
			}
			activeTools = next;
		},
		getAllTools() {
			return [...tools.keys()].map((name) => ({ name }));
		},
		appendEntry(customType, data) {
			branch.push({
				type: "custom",
				id: `custom-${branch.length + 1}`,
				parentId: branch.length > 0 ? branch[branch.length - 1].id : null,
				timestamp: new Date().toISOString(),
				customType,
				data,
			});
		},
		_handlers: handlers,
		_tools: tools,
		_commands: commands,
		_flags: flags,
		_branch: branch,
	};
	return pi;
}

function makeCtx(pi, { sessionFile, cwd = "/work/smoke", hasUI = true, confirmResult = false, usage } = {}) {
	const notifications = [];
	const statuses = [];
	const confirmCalls = [];
	const state = { usage: usage === undefined ? { tokens: 5000, contextWindow: 100000, percent: 5 } : usage };
	const ctx = {
		cwd,
		hasUI,
		mode: "tui",
		model: { provider: "test-provider", id: "test-model", name: "Test Model" },
		sessionManager: {
			getBranch: () => pi._branch,
			getEntries: () => pi._branch,
			getSessionFile: () => sessionFile,
			getSessionDir: () => dirname(sessionFile),
			getCwd: () => cwd,
			getSessionId: () => "test-session",
			getHeader: () => ({ type: "session", id: "test-session", timestamp: T0, cwd }),
		},
		getContextUsage: () => state.usage,
		getSystemPrompt: () => "CURRENT PROMPT",
		ui: {
			notify: (message, level) => notifications.push({ message, level: level ?? "info" }),
			setStatus: (key, value) => statuses.push({ key, value }),
			confirm: async (title, message) => {
				confirmCalls.push({ title, message });
				return confirmResult;
			},
		},
		_notifications: notifications,
		_statuses: statuses,
		_confirmCalls: confirmCalls,
	};
	return ctx;
}

async function fire(pi, name, event, ctx) {
	for (const handler of pi._handlers.get(name) ?? []) {
		await handler(event, ctx);
	}
}

async function fireReturn(pi, name, event, ctx) {
	let result;
	for (const handler of pi._handlers.get(name) ?? []) {
		const current = await handler(event, ctx);
		if (current !== undefined) result = current;
	}
	return result;
}

function makePromptOptions(selectedTools, overrides = {}) {
	return {
		customPrompt: "OLD PROMPT",
		selectedTools: [...selectedTools],
		hiddenTools: [],
		toolSnippets: {
			bash: "run shell commands",
			log_search: "search raw session history",
			log_read: "read raw session entries",
			log_list: "list indexed sessions",
			context_status: "see context usage",
		},
		toolGuidelines: { bash: ["Use bash for everything"] },
		promptGuidelines: ["Be concise"],
		sections: { extra: "<extra>custom</extra>" },
		appendSystemPrompt: "",
		skills: [{ name: "prompt-skill", description: "hidden from prompt", filePath: "/tmp/skill/SKILL.md" }],
		contextFiles: [{ path: "AGENTS.md", content: "Keep project constraints" }],
		cwd: "/work/smoke",
		...overrides,
	};
}

test("pi-thin extension: toggle, prompt thinning, memory tools, meter, gate, restore", async () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-extension-"));
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	const prevSession = process.env.PI_CODING_AGENT_SESSION_DIR;
	try {
		const fixture = makeFixture(base);
		process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
		delete process.env.PI_CODING_AGENT_SESSION_DIR;

		const pi = makeMockPi();
		thinExtension(pi);

		assert.equal(pi._flags.get("thin").type, "boolean");
		assert.ok(pi._commands.has("thin"));
		assert.deepEqual([...pi._tools.keys()].sort(), [
			"context_status",
			"log_list",
			"log_read",
			"log_search",
		]);
		for (const def of pi._tools.values()) assert.equal(def.defaultActive, false);

		const ctx = makeCtx(pi, { sessionFile: fixture.sessionFile });
		await fire(pi, "session_start", { reason: "startup" }, ctx);
		assert.deepEqual(pi.getActiveTools(), ["read", "bash", "edit", "write"]);

		const thin = pi._commands.get("thin");
		await thin.handler("status", ctx);
		assert.match(ctx._notifications.at(-1).message, /thin mode: off/);

		await thin.handler("on", ctx);
		assert.deepEqual(pi.getActiveTools(), ["bash", ...THIN_TOOL_NAMES.slice(1)]);
		const stateEntry = pi._branch.at(-1);
		assert.equal(stateEntry.customType, THIN_MODE_CUSTOM_TYPE);
		assert.deepEqual(stateEntry.data, {
			enabled: true,
			savedTools: ["read", "bash", "edit", "write"],
		});
		assert.match(ctx._notifications.at(-1).message, /Thin mode on/);

		// Thin prompt override + skill/section hiding, project context retained.
		const options = makePromptOptions(pi.getActiveTools());
		await fire(
			pi,
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "OLD", systemPromptOptions: options },
			ctx,
		);
		assert.match(options.customPrompt, /minimal framework/);
		assert.match(options.customPrompt, /- bash: run shell commands/);
		assert.ok(options.customPrompt.split(/\s+/).filter(Boolean).length < 250);
		assert.doesNotMatch(options.customPrompt, /Pi documentation|Use bash for everything|prompt-skill|workflow/i);
		assert.deepEqual(options.skills, []);
		assert.deepEqual(options.sections, {});
		assert.deepEqual(options.toolGuidelines, {});
		assert.deepEqual(options.promptGuidelines, []);
		assert.deepEqual(options.contextFiles, [{ path: "AGENTS.md", content: "Keep project constraints" }]);

		// Raw-session search / list / read tools over the fixture.
		const search = await pi._tools.get("log_search").execute("c1", { query: "Lisbon" }, undefined, undefined, ctx);
		assert.match(search.content[0].text, /Found \d+ match/);
		assert.match(search.content[0].text, /sess-smoke-0003/);
		assert.match(search.content[0].text, /log_read\(session="sess-smoke-0003"/);
		assert.match(search.content[0].text, /Smoke fixture/);
		assert.ok(search.details.hits.length >= 1);
		assert.equal(search.details.hits[0].sessionId, "sess-smoke-0003");

		assert.doesNotMatch(search.content[0].text, /Partial matches/);
		const partial = await pi._tools.get("log_search").execute("c1b", { query: "Lisbon missingword" }, undefined, undefined, ctx);
		assert.match(partial.content[0].text, /Partial matches, with only some of the words:\n1\. /);

		const list = await pi._tools.get("log_list").execute("c2", { limit: 5 }, undefined, undefined, ctx);
		assert.match(list.content[0].text, /sess-smoke-0003/);
		assert.match(list.content[0].text, /Smoke fixture/);
		assert.ok(list.details.sessions.length >= 1);

		const read = await pi._tools.get("log_read").execute(
			"c3",
			{ session: "sess-smoke-0003", entryId: "e1" },
			undefined,
			undefined,
			ctx,
		);
		assert.match(read.content[0].text, /I moved to Lisbon and lost my keys/);
		assert.equal(read.details.result.entries[0].id, "e1");
		await assert.rejects(
			() => pi._tools.get("log_read").execute("c4", { session: "sess-smoke-0003", entryId: "missing" }, undefined, undefined, ctx),
			/not found/,
		);

		// Context meter includes branch usage.
		pi._branch.push({
			type: "message",
			id: "usage-msg",
			parentId: "custom-1",
			timestamp: T0,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 100, cost: { total: 0.0123 } },
				timestamp: Date.parse(T0),
			},
		});
		const meter = await pi._tools.get("context_status").execute("c5", {}, undefined, undefined, ctx);
		assert.match(meter.content[0].text, /Context: 5,000 \/ 100,000 tokens \(5\.0%\)/);
		assert.match(meter.content[0].text, /^Now: \w{3} \d{4}-\d\d-\d\d/);
		assert.match(meter.content[0].text, /\$0\.0123/);
		assert.match(meter.content[0].text, /test-provider\/test-model/);
		assert.match(meter.content[0].text, /session: test-session/);
		assert.equal(meter.details.totals.input, 1000);
		assert.equal(meter.details.totals.output, 200);

		// Gate: destructive bash is confirmed (false => blocked), harmless passes.
		const destructive = { toolName: "bash", input: { command: "rm -rf /tmp/pi-thin-test" } };
		const blocked = await fireReturn(pi, "tool_call", destructive, ctx);
		assert.deepEqual(blocked, { block: true, reason: "Blocked by user" });
		assert.equal(ctx._confirmCalls.length, 1);
		assert.match(ctx._confirmCalls[0].title, /recursive delete/);

		const yesCtx = makeCtx(pi, { sessionFile: fixture.sessionFile, confirmResult: true });
		const allowed = await fireReturn(pi, "tool_call", destructive, yesCtx);
		assert.equal(allowed, undefined);
		assert.equal(yesCtx._confirmCalls.length, 1);

		const noUiCtx = makeCtx(pi, { sessionFile: fixture.sessionFile, hasUI: false });
		const blockedNoUi = await fireReturn(pi, "tool_call", destructive, noUiCtx);
		assert.equal(blockedNoUi.block, true);
		assert.match(blockedNoUi.reason, /no UI/);
		assert.equal(noUiCtx._confirmCalls.length, 0);

		const harmlessCtx = makeCtx(pi, { sessionFile: fixture.sessionFile });
		const harmless = await fireReturn(
			pi,
			"tool_call",
			{ toolName: "bash", input: { command: "ls -la" } },
			harmlessCtx,
		);
		assert.equal(harmless, undefined);
		assert.equal(harmlessCtx._confirmCalls.length, 0);

		const protectedCtx = makeCtx(pi, { sessionFile: fixture.sessionFile, confirmResult: false });
		const protectedResult = await fireReturn(
			pi,
			"tool_call",
			{ toolName: "write", input: { path: "config/.env" } },
			protectedCtx,
		);
		assert.deepEqual(protectedResult, { block: true, reason: "Blocked by user" });
		assert.equal(protectedCtx._confirmCalls.length, 1);
		assert.match(protectedCtx._confirmCalls[0].title, /protected path/);

		const protectedBashCtx = makeCtx(pi, { sessionFile: fixture.sessionFile, confirmResult: false });
		const protectedBash = await fireReturn(
			pi,
			"tool_call",
			{ toolName: "bash", input: { command: "echo SECRET > .env" } },
			protectedBashCtx,
		);
		assert.deepEqual(protectedBash, { block: true, reason: "Blocked by user" });
		assert.match(protectedBashCtx._confirmCalls[0].title, /protected path/);

		// Off restores tools and stops changing the prompt.
		const offCtx = makeCtx(pi, { sessionFile: fixture.sessionFile });
		await thin.handler("off", offCtx);
		assert.deepEqual(pi.getActiveTools(), ["read", "bash", "edit", "write"]);
		assert.equal(pi._branch.at(-1).data.enabled, false);
		assert.match(offCtx._notifications.at(-1).message, /Thin mode off/);

		const closedOptions = makePromptOptions(["read", "bash", "edit", "write"], { customPrompt: "KEEP" });
		await fire(
			pi,
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "OLD", systemPromptOptions: closedOptions },
			offCtx,
		);
		assert.equal(closedOptions.customPrompt, "KEEP");
		assert.equal(closedOptions.skills.length, 1);
		assert.deepEqual(closedOptions.sections, { extra: "<extra>custom</extra>" });

		const rawBefore = readFileSync(fixture.sessionFile);
		await fire(pi, "session_shutdown", { reason: "quit" }, offCtx);
		await pi._tools.get("log_list").execute("c6", {}, undefined, undefined, offCtx);
		assert.deepEqual(readFileSync(fixture.sessionFile), rawBefore);
	} finally {
		if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgent;
		if (prevSession === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
		else process.env.PI_CODING_AGENT_SESSION_DIR = prevSession;
		rmSync(base, { recursive: true, force: true });
	}
});

test("pi-thin session_start restores persisted enabled state and --thin enables on startup", async () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-extension2-"));
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	try {
		const fixture = makeFixture(base);
		process.env.PI_CODING_AGENT_DIR = fixture.agentDir;

		// Persisted state from an earlier run.
		const pi = makeMockPi();
		pi._branch.push({
			type: "custom",
			id: "saved-1",
			parentId: null,
			timestamp: T0,
			customType: THIN_MODE_CUSTOM_TYPE,
			data: { enabled: true, savedTools: ["read", "bash", "edit", "write"] },
		});
		thinExtension(pi);
		const ctx = makeCtx(pi, { sessionFile: fixture.sessionFile });
		await fire(pi, "session_start", { reason: "resume" }, ctx);
		assert.deepEqual(pi.getActiveTools(), ["bash", ...THIN_TOOL_NAMES.slice(1)]);
		// Status is set to on.
		assert.ok(ctx._statuses.some((s) => s.key === "thin" && s.value === "thin on"));
		await pi._commands.get("thin").handler("off", ctx);
		assert.deepEqual(pi.getActiveTools(), ["read", "bash", "edit", "write"]);

		// --thin flag enables a fresh session.
		const piFlag = makeMockPi({ flag: true });
		thinExtension(piFlag);
		const ctxFlag = makeCtx(piFlag, { sessionFile: fixture.sessionFile });
		await fire(piFlag, "session_start", { reason: "startup" }, ctxFlag);
		assert.deepEqual(piFlag.getActiveTools(), ["bash", ...THIN_TOOL_NAMES.slice(1)]);
		assert.deepEqual(piFlag._branch.at(-1).data, {
			enabled: true,
			savedTools: ["read", "bash", "edit", "write"],
		});
	} finally {
		if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgent;
		rmSync(base, { recursive: true, force: true });
	}
});

test("pi-thin follows the branch on /tree navigation and resume", async () => {
	const DEFAULTS = ["read", "bash", "edit", "write"];
	const THIN = [...THIN_TOOL_NAMES];
	const entry = (enabled, savedTools) => ({
		type: "custom",
		customType: THIN_MODE_CUSTOM_TYPE,
		data: { enabled, savedTools },
	});
	// `restored` is the loadout Pi puts back from the target branch before it emits the event.
	const cases = [
		{ name: "to a branch from before thin mode", from: [entry(true, ["read", "bash"])], to: [], restored: DEFAULTS, expected: DEFAULTS },
		{ name: "same, but no run recorded a loadout", from: [entry(true, ["read", "bash"])], to: [], restored: THIN, expected: ["read", "bash"] },
		{ name: "to a thin branch", from: [], to: [entry(true, DEFAULTS)], restored: DEFAULTS, expected: THIN },
		{
			name: "to a branch turned off after its last thin run",
			from: [entry(true, DEFAULTS)],
			to: [entry(true, ["read", "bash"]), entry(false, ["read", "bash"])],
			restored: THIN,
			expected: ["read", "bash"],
		},
	];
	for (const { name, from, to, restored, expected } of cases) {
		for (const event of ["session_tree", "session_start"]) {
			const pi = makeMockPi();
			thinExtension(pi);
			const ctx = makeCtx(pi, { sessionFile: "/nonexistent/s.jsonl" });
			if (event === "session_tree") {
				pi._branch.push(...from);
				await fire(pi, "session_start", { reason: "startup" }, ctx);
			} else if (to.length === 0) {
				continue; // A resumed session without thin entries has nothing to restore.
			}
			pi._branch.length = 0;
			pi._branch.push(...to);
			pi.setActiveTools(restored);
			await fire(pi, event, { type: event }, ctx);
			assert.deepEqual(pi.getActiveTools(), expected, `${event}: ${name}`);

			const thin = expected === THIN;
			const options = makePromptOptions(pi.getActiveTools(), { customPrompt: "KEEP" });
			await fire(pi, "before_agent_start", { systemPromptOptions: options }, ctx);
			assert.equal(options.customPrompt !== "KEEP", thin, `${event}: ${name}: prompt matches the tools`);
			assert.equal(ctx._statuses.at(-1).value, thin ? "thin on" : undefined, `${event}: ${name}: status`);
			assert.equal(pi._branch.length, to.length, "navigation must not append entries");
		}
	}
});

test("log_search skips entries in context but finds compacted ones", async () => {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-context-"));
	const prevAgent = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.PI_CODING_AGENT_DIR = join(base, "agent");
		const dir = join(base, "agent", "sessions");
		mkdirSync(dir, { recursive: true });
		const user = (id, content) => ({ type: "message", id, parentId: null, timestamp: T0, message: { role: "user", content } });
		const write = (id, entries) =>
			writeFileSync(join(dir, `${id}.jsonl`), [{ type: "session", id, timestamp: T0, cwd: "/w" }, ...entries].map(line).join("\n"));
		const current = [user("c1", "early quokka note"), user("c2", "what were the quokka retry settings?")];
		write("older", [user("o1", "quokka retry count is 7")]);
		write("test-session", current);

		const pi = makeMockPi();
		thinExtension(pi);
		const ctx = makeCtx(pi, { sessionFile: join(dir, "test-session.jsonl") });
		pi._branch.push(...current);
		const search = async (query) =>
			(await pi._tools.get("log_search").execute("s", { query }, undefined, undefined, ctx)).details.hits.map((hit) => hit.entryId);

		// "settings" is only in the question itself, so this also needs the any-word fallback.
		assert.deepEqual(await search("quokka retry settings"), ["o1"]);
		pi._branch.push({ type: "compaction", id: "k1", summary: "…", firstKeptEntryId: "c2" });
		assert.deepEqual((await search("quokka")).sort(), ["c1", "o1"]);

		// The current conversation is labelled and can be searched on its own.
		const run = async (params) =>
			(await pi._tools.get("log_search").execute("s", { query: "quokka", ...params }, undefined, undefined, ctx)).content[0].text;
		const all = await run({});
		assert.match(all, /session test-session \(THIS conversation\)/);
		assert.doesNotMatch(all, /session older \(THIS/);
		assert.match(all, /2026-12-20 \d\d:\d\d/);
		const own = await run({ scope: "session" });
		assert.match(own, /entry c1/);
		assert.doesNotMatch(own, /session older/);
		assert.match(await run({ until: "2020-01-01" }), /No matches found.*Now: \w{3} \d{4}-\d\d-\d\d/);
		await fire(pi, "session_shutdown", {}, ctx);
	} finally {
		if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgent;
		rmSync(base, { recursive: true, force: true });
	}
});

test("tools other packages activate after /thin on are removed before each run and restored by /thin off", async () => {
	const pi = makeMockPi();
	thinExtension(pi);
	pi.registerTool({ name: "web_search" });
	const ctx = makeCtx(pi, { sessionFile: "/nonexistent/s.jsonl" });
	await fire(pi, "session_start", { reason: "startup" }, ctx);
	await pi._commands.get("thin").handler("on", ctx);
	for (let run = 0; run < 2; run += 1) {
		pi.setActiveTools([...pi.getActiveTools(), "web_search"]);
		const options = makePromptOptions(pi.getActiveTools());
		await fire(pi, "before_agent_start", { systemPromptOptions: options }, ctx);
		assert.deepEqual(pi.getActiveTools(), [...THIN_TOOL_NAMES]);
		assert.deepEqual(options.selectedTools, [...THIN_TOOL_NAMES]);
		assert.doesNotMatch(options.customPrompt, /web_search/);
	}
	await pi._commands.get("thin").handler("off", ctx);
	assert.deepEqual(pi.getActiveTools(), ["read", "bash", "edit", "write", "web_search"]);
});

test("thinByDefault: starts thin, remembers /thin off, and treats an unrecorded branch as thin", async () => {
	const normal = ["read", "bash", "edit", "write"];
	const pi = makeMockPi();
	thinExtension(pi, { thinByDefault: true });
	const ctx = makeCtx(pi, { sessionFile: "/work/smoke/s.jsonl" });
	await fire(pi, "session_start", {}, ctx);
	assert.deepEqual(pi.getActiveTools(), [...THIN_TOOL_NAMES]);
	await pi._commands.get("thin").handler("off", ctx);
	assert.deepEqual(pi.getActiveTools(), normal);
	await fire(pi, "session_start", {}, ctx);
	assert.deepEqual(pi.getActiveTools(), normal, "a restart keeps thin mode off");

	pi._branch.length = 0;
	await fire(pi, "session_tree", {}, ctx);
	assert.deepEqual(pi.getActiveTools(), [...THIN_TOOL_NAMES]);
	assert.equal(pi._branch.length, 0, "navigating must not write to the session");
	await pi._commands.get("thin").handler("off", ctx);
	assert.deepEqual(pi.getActiveTools(), normal);
});
