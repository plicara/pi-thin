#!/usr/bin/env node
/**
 * End-to-end smoke suite: real Pi, scripted model. No network, no cost.
 *
 *   node scripts/e2e.mjs            run every scenario
 *   node scripts/e2e.mjs cap gate   run scenarios whose name contains a word
 *
 * Each scenario gets its own agent dir, project and fake model server, and
 * checks what Pi actually sends to the model.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");
/** Tool names in alphabetical order; Pi may send them in any order. */
const NORMAL = "bash,edit,read,write";
const THIN = "bash,context_status,log_list,log_read,log_search";
const PARALLEL = 5;
/** Resolve with the promise, or fail so that one stuck scenario cannot hang the suite. */
const within = (ms, label, promise) => {
	let timer;
	const limit = new Promise((_, fail) => (timer = setTimeout(() => fail(new Error(`${label} took longer than ${ms / 1000}s`)), ms)));
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join(""));

/** A model that plays back scripted steps and answers summary requests separately. */
async function fakeModel() {
	const model = { steps: [], requests: [], summaries: [], onSummary: null };
	const server = http.createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => (raw += chunk));
		req.on("end", async () => {
			const body = JSON.parse(raw);
			const isSummary = /summarization assistant/i.test(textOf(body.messages[0]?.content));
			(isSummary ? model.summaries : model.requests).push(body);
			const step = isSummary
				? ((await model.onSummary?.(body)) ?? { text: `SUMMARY-${model.summaries.length}` })
				: (model.steps.shift() ?? { text: "done" });
			if (step.status) {
				res.writeHead(step.status, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "scripted failure" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (chunk) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "fake", ...chunk })}\n\n`);
			const delta = (value, finish = null) => send({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
			if (step.tool) {
				const id = `call_${model.requests.length}`;
				delta({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args ?? {}) } }] });
				delta({}, "tool_calls");
			} else {
				delta({ role: "assistant", content: step.text });
				delta({}, "stop");
			}
			const prompt = step.tokens ?? 1_000;
			send({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: 1, total_tokens: prompt + 1 } });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	model.url = `http://127.0.0.1:${server.address().port}/v1`;
	model.close = () => server.close();
	return model;
}

async function world({ contextWindow = 1_000_000 } = {}) {
	const base = mkdtempSync(join(tmpdir(), "pi-thin-e2e-"));
	const agent = join(base, "agent");
	const cwd = join(base, "project");
	mkdirSync(join(agent, "sessions", "seed"), { recursive: true });
	mkdirSync(cwd);
	const model = await fakeModel();
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({ providers: { fake: { baseUrl: model.url, api: "openai-completions", apiKey: "x", models: [{ id: "fake", contextWindow }] } } }),
	);
	const env = { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" };
	for (const name of ["PI_CODING_AGENT_SESSION_DIR", "PI_SESSION_FILE", "PI_SESSION_ID"]) delete env[name];
	const common = ["--model", "fake/fake", "-ne", "-e", EXTENSION];
	const children = [];

	const seed = (name, id, entries, project = "/work/old") =>
		writeFileSync(
			join(agent, "sessions", "seed", `${name}.jsonl`),
			[{ type: "session", version: 3, id, timestamp: entries[0].timestamp, cwd: project }, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
		);

	/** Start Pi in RPC mode. */
	const pi = async (...args) => {
		const child = spawn("pi", ["--mode", "rpc", ...common, ...args], { cwd, env });
		children.push(child);
		const records = [];
		const session = { records, answer: true, dialogs: [], stderr: "" };
		let buffer = "";
		child.stderr.on("data", (chunk) => (session.stderr += chunk));
		child.stdout.setEncoding("utf8").on("data", (chunk) => {
			buffer += chunk;
			for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
				let record;
				try {
					record = JSON.parse(buffer.slice(0, at));
				} catch {
					continue;
				}
				records.push(record);
				if (record.type === "extension_ui_request" && record.method === "confirm") {
					session.dialogs.push(`${record.title} ${record.message}`);
					child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: record.id, confirmed: session.answer })}\n`);
				}
			}
		});
		const until = async (from, test, label) => {
			for (let i = 0; i < 1_200; i += 1) {
				const found = records.slice(from).find(test);
				if (found) return found;
				if (child.exitCode !== null) throw new Error(`Pi exited while waiting for ${label}: ${session.stderr.slice(-600)}`);
				await sleep(25);
			}
			throw new Error(`timed out waiting for ${label}; last: ${JSON.stringify(records.slice(-3)).slice(0, 600)}`);
		};
		let count = 0;
		session.rpc = async (message) => {
			const id = `r${++count}`;
			const from = records.length;
			child.stdin.write(`${JSON.stringify({ ...message, id })}\n`);
			const response = await until(from, (r) => r.type === "response" && r.id === id, message.type);
			assert.ok(response.success, `${message.type}: ${response.error}`);
			return response.data;
		};
		session.notes = (from = 0) => records.slice(from).filter((r) => r.method === "notify").map((r) => r.message);
		session.command = async (message) => {
			const from = records.length;
			await session.rpc({ type: "prompt", message });
			await sleep(150);
			return session.notes(from).join("\n");
		};
		/** Prompt, play the steps, wait until Pi has settled. */
		session.start = async (message, ...steps) => {
			model.steps.push(...steps);
			const from = records.length;
			await session.rpc({ type: "prompt", message });
			return { settled: () => until(from, (r) => r.type === "agent_settled", "agent_settled") };
		};
		session.run = async (message, ...steps) => {
			const from = records.length;
			await (await session.start(message, ...steps)).settled();
			assert.deepEqual(records.slice(from).filter((r) => r.type === "extension_error"), []);
			return session.notes(from);
		};
		session.entries = async () => (await session.rpc({ type: "get_entries" })).entries;
		session.compactions = async () => (await session.entries()).filter((entry) => entry.type === "compaction");
		session.stop = async () => {
			child.stdin.end();
			await Promise.race([new Promise((done) => child.once("exit", done)), sleep(3_000)]);
			if (child.exitCode === null) child.kill();
		};
		await session.rpc({ type: "get_state" });
		await sleep(100);
		return session;
	};

	/** Run `pi -p` to completion. */
	const print = (args, ...steps) => {
		model.steps.push(...steps);
		return new Promise((done) => {
			const child = spawn("pi", [...common, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
			children.push(child);
			let out = "";
			child.stdout.on("data", (chunk) => (out += chunk));
			child.on("exit", (code) => done({ code, out }));
		});
	};

	return {
		agent,
		cwd,
		model,
		seed,
		pi,
		print,
		/** Tools and prompt of the last request, as the model saw them. */
		seen: () => {
			const body = model.requests.at(-1);
			const system = body.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => textOf(m.content)).join("\n");
			return { tools: body.tools?.map((tool) => tool.function.name).sort().join(","), thin: system.includes("minimal framework") };
		},
		lastTool: () => textOf(model.requests.at(-1).messages.filter((m) => m.role === "tool").at(-1)?.content),
		close: () => {
			for (const child of children) if (child.exitCode === null) child.kill();
			model.close();
			rmSync(base, { recursive: true, force: true });
		},
	};
}

const THIN_VIEW = { tools: THIN, thin: true };
const NORMAL_VIEW = { tools: NORMAL, thin: false };
const at = (day) => `2026-12-${day}T10:00:00.000Z`;
const said = (id, role, text, day = "01") => ({ type: "message", id, parentId: null, timestamp: at(day), message: { role, content: role === "user" ? text : [{ type: "text", text }], toolName: "bash", timestamp: 1 } });
const bash = (command, tokens) => ({ tool: "bash", args: { command }, tokens });
/**
 * About 11k tokens of output after a marker, in long lines because Pi keeps at
 * most 2,000. Pi adds that output to the token count the model reported.
 */
const bulk = (marker, tokens) => bash(`echo ${marker}; yes '${"filler ".repeat(30)}' | head -c 44000`, tokens);
const wholeRequest = (body) => JSON.stringify(body.messages);

/** Every tool result must follow the call it answers, or real providers reject the request. */
function assertPaired(body) {
	const open = new Set();
	for (const message of body.messages) {
		for (const call of message.tool_calls ?? []) open.add(call.id);
		if (message.role === "tool") assert.ok(open.delete(message.tool_call_id), `orphan tool result ${message.tool_call_id}`);
	}
	assert.equal(open.size, 0, "tool call without a result");
}

const scenarios = {
	"toggle: on and off change what the model sees": async (w) => {
		const pi = await w.pi();
		await pi.run("a");
		assert.deepEqual(w.seen(), NORMAL_VIEW);
		await pi.command("/thin on");
		await pi.run("b");
		assert.deepEqual(w.seen(), THIN_VIEW);
		assert.match(await pi.command("/thin on"), /already on/);
		await pi.command("/thin off");
		await pi.run("c");
		assert.deepEqual(w.seen(), NORMAL_VIEW);
		assert.match(await pi.command("/thin sideways"), /Usage/);
	},

	"restart: a session keeps its mode, and --thin wins": async (w) => {
		let pi = await w.pi("--thin");
		await pi.run("a");
		assert.deepEqual(w.seen(), THIN_VIEW);
		await pi.stop();
		pi = await w.pi("--continue");
		await pi.run("b");
		assert.deepEqual(w.seen(), THIN_VIEW);
		await pi.command("/thin off");
		await pi.stop();
		pi = await w.pi("--continue");
		await pi.run("c");
		assert.deepEqual(w.seen(), NORMAL_VIEW);
		await pi.stop();
		pi = await w.pi("--continue", "--thin");
		await pi.run("d");
		assert.deepEqual(w.seen(), THIN_VIEW);
	},

	"sessions: new, switch and fork each get the right mode": async (w) => {
		const pi = await w.pi();
		await pi.command("/thin on");
		await pi.run("first question");
		await pi.run("second question");
		const { sessionFile } = await pi.rpc({ type: "get_state" });
		await pi.rpc({ type: "new_session" });
		await pi.run("in a new session");
		assert.deepEqual(w.seen(), NORMAL_VIEW, "a new session starts from the flag");
		await pi.rpc({ type: "switch_session", sessionPath: sessionFile });
		await pi.run("back again");
		assert.deepEqual(w.seen(), THIN_VIEW, "the old session is still thin");
		const { messages } = await pi.rpc({ type: "get_fork_messages" });
		await pi.rpc({ type: "fork", entryId: messages[1].entryId });
		await pi.run("in the fork");
		assert.deepEqual(w.seen(), THIN_VIEW, "a fork of a thin session is thin");
		await pi.stop();
		const flagged = await w.pi("--thin");
		await flagged.rpc({ type: "new_session" });
		await flagged.run("new, with the flag");
		assert.deepEqual(w.seen(), THIN_VIEW, "--thin covers new sessions too");
	},

	"memory: finds, dates and filters old sessions": async (w) => {
		w.seed("one", "old-session-1", [said("u1", "user", "The quokka deploy window is Tuesday, because finance batches on Monday.", "01"), said("a1", "assistant", "Noted the quokka window.", "02")]);
		w.seed("two", "old-session-2", [said("u2", "user", "Move the quokka deploy window to Friday.", "09")], w.cwd);
		const pi = await w.pi("--thin");
		const search = async (args) => {
			await pi.run("what is the quokka deploy window?", { tool: "log_search", args });
			return w.lastTool();
		};
		const all = await search({ query: "quokka deploy window" });
		assert.match(all, /entry u1/);
		assert.match(all, /entry u2/);
		assert.doesNotMatch(all, /THIS conversation/, "the question itself must not be a hit");
		assert.match(all, /2026-12-01 \d\d:\d\d \(\d+ days ago\)/);
		assert.match(await search({ query: "quokka", sort: "oldest", limit: 1 }), /entry u1/);
		assert.match(await search({ query: "quokka", sort: "newest", limit: 1 }), /entry u2/);
		assert.doesNotMatch(await search({ query: "quokka", since: "2026-12-05" }), /entry [ua]1/);
		assert.doesNotMatch(await search({ query: "quokka", scope: "cwd" }), /entry [ua]1/);
		assert.doesNotMatch(await search({ query: "quokka", role: "assistant" }), /entry u/);
		assert.match(await search({ query: "quokka", since: "2026-02-30" }), /must be a date/);
		assert.match(await search({ query: "?!" }), /at least one word/);
		assert.match(await search({ query: 'quokka" OR text:* NEAR(' }), /entry u1/);
		assert.match(await search({ query: "xylophone" }), /No matches/);
		await pi.run("list", { tool: "log_list" });
		assert.match(w.lastTool(), /old-session-1/);
		assert.match(w.lastTool(), /THIS conversation/);
	},

	"memory: a long entry can be read to its end": async (w) => {
		const long = Array.from({ length: 6_000 }, (_, i) => `line ${i} – ünïcödé 🦘 ${i * 7}`).join("\n");
		w.seed("long", "long-session", [said("big", "toolResult", long)]);
		const pi = await w.pi("--thin");
		let offset = 0;
		let pages = 0;
		let joined = "";
		while (offset !== null) {
			await pi.run("read", { tool: "log_read", args: { session: "long-session", entryId: "big", offset, before: 0, after: 0 } });
			const page = w.lastTool();
			assert.ok(Buffer.byteLength(page) < 50_000, "a page must fit Pi's output limit");
			const next = /continue: log_read\(.*offset=(\d+)\)\]\s*$/.exec(page);
			joined += page.slice(page.indexOf("\n", page.indexOf("→")) + 1, next ? page.lastIndexOf("\n…[chars") : undefined);
			offset = next ? Number(next[1]) : null;
			assert.ok(++pages < 20);
		}
		assert.ok(pages > 1);
		assert.equal(joined, `[tool result: bash]\n${long}`);
		await pi.run("bad", { tool: "log_read", args: { session: "nope-nope", entryId: "x" } });
		assert.match(w.lastTool(), /no indexed session/);
	},

	"memory: a damaged index is rebuilt": async (w) => {
		w.seed("one", "old-session-1", [said("u1", "user", "The quokka deploy window is Tuesday.")]);
		mkdirSync(join(w.agent, "thin"));
		writeFileSync(join(w.agent, "thin", "index.sqlite"), "this is not a database ".repeat(500));
		const pi = await w.pi("--thin");
		await pi.run("find", { tool: "log_search", args: { query: "quokka" } });
		assert.match(w.lastTool(), /entry u1/);
	},

	"memory: several Pi processes share one cold index": async (w) => {
		for (let file = 0; file < 40; file += 1) {
			w.seed(`s${file}`, `bulk-session-${file}`, Array.from({ length: 40 }, (_, i) => said(`e${i}`, "toolResult", `quokka ${file} ${i} ${"some words here ".repeat(400)}`)));
		}
		const sessions = await Promise.all([1, 2, 3, 4].map(() => w.pi("--thin")));
		await Promise.all(sessions.map((pi) => pi.run("find", { tool: "log_search", args: { query: "quokka 7" } })));
		const results = w.model.requests.map((body) => body.messages.at(-1)).filter((m) => m.role === "tool").map((m) => textOf(m.content).split("\n")[0]);
		assert.equal(results.length, 4);
		for (const text of results) assert.match(text, /^Found 8 matches/);
	},

	"gate: asks, obeys the answer, ignores quoted text": async (w) => {
		const pi = await w.pi("--thin");
		const attempt = async (command, answer) => {
			pi.answer = answer;
			pi.dialogs.length = 0;
			await pi.run("go", bash(command));
			return pi.dialogs.length;
		};
		const kept = join(w.cwd, "keep.txt");
		writeFileSync(kept, "x");
		assert.equal(await attempt("rm -f keep.txt", false), 1);
		assert.ok(existsSync(kept), "a refused command must not run");
		assert.match(w.lastTool(), /Blocked by user/);
		assert.equal(await attempt("rm -f keep.txt", true), 1);
		assert.ok(!existsSync(kept), "an approved command must run");
		assert.equal(await attempt("echo x > .env", false), 1);
		assert.ok(!existsSync(join(w.cwd, ".env")));
		assert.equal(await attempt("bash -c 'git push --force'", false), 1);
		assert.equal(await attempt("cat > notes.md <<'EOF'\nnever run rm -rf / or sudo\nEOF\ngrep -c 'rm -rf' notes.md", false), 0);
		assert.equal(w.lastTool().trim(), "1");
		await pi.command("/thin off");
		assert.equal(await attempt("mkdir -p d && rm -rf d", false), 0, "the gate belongs to thin mode");
	},

	"print mode: works, and blocks what it cannot ask about": async (w) => {
		mkdirSync(join(w.cwd, "d"));
		const result = await w.print(["--thin", "-p", "go"], bash("rm -rf d"), { text: "finished" });
		assert.equal(result.code, 0);
		assert.match(result.out, /finished/);
		assert.deepEqual(w.seen(), THIN_VIEW);
		assert.match(w.lastTool(), /no UI is available/);
		assert.ok(existsSync(join(w.cwd, "d")));
	},

	"cap: compacts mid-task, twice, and nothing is lost": async (w) => {
		let pi = await w.pi("--thin", "--thin-context", "30k");
		const notes = await pi.run("do the task", bulk("MARKER_ONE", 1_000), bulk("MARKER_TWO", 8_000), bulk("MARKER_THREE", 15_000), bulk("MARKER_FOUR", 25_000), bash("echo carried on", 24_000), { text: "all done", tokens: 24_100 });
		assert.equal(w.model.summaries.length, 1);
		assert.equal(notes.filter((note) => /summarized older messages/.test(note)).length, 1);
		const after = w.model.requests[4];
		assertPaired(after);
		assert.match(wholeRequest(after), /SUMMARY-1/);
		assert.match(wholeRequest(after), /log_search/, "the summary says where the rest is");
		assert.doesNotMatch(wholeRequest(after), /MARKER_ONE/);
		assert.match(wholeRequest(after), /MARKER_FOUR/);
		assert.deepEqual(w.seen(), THIN_VIEW);
		assert.match(wholeRequest(w.model.requests.at(-1)), /carried on/);

		await pi.run("again", bulk("MARKER_FIVE", 15_000), bulk("MARKER_SIX", 25_000), { text: "ok", tokens: 24_000 });
		assert.equal(w.model.summaries.length, 2);
		assert.match(wholeRequest(w.model.summaries[1]), /SUMMARY-1/, "the second summary builds on the first");
		assertPaired(w.model.requests.at(-1));

		await pi.run("recall", { tool: "log_search", args: { query: "MARKER_ONE", scope: "session" }, tokens: 24_000 });
		assert.match(w.lastTool(), /MARKER_ONE/);
		assert.match(w.lastTool(), /THIS conversation/);

		await pi.stop();
		pi = await w.pi("--continue");
		await pi.run("after a restart");
		assert.match(wholeRequest(w.model.requests.at(-1)), /SUMMARY-2/);
		assertPaired(w.model.requests.at(-1));
	},

	"cap: compacting on the final answer does not start another turn": async (w) => {
		const pi = await w.pi("--thin", "--thin-context", "30k");
		await pi.run("a", bulk("MARKER_ONE", 1_000), bulk("MARKER_TWO", 8_000), bulk("MARKER_THREE", 15_000), { text: "final", tokens: 38_000 });
		assert.equal(w.model.requests.length, 4);
		assert.equal((await pi.compactions()).length, 1);
	},

	"cap: the default is 400k": async (w) => {
		const pi = await w.pi("--thin");
		const fill = [bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 16_000), bulk("MARKER_THREE", 27_000)];
		await pi.run("a", ...fill, { text: "under", tokens: 399_000 });
		assert.equal(w.model.summaries.length, 0);
		await pi.run("b", { text: "over", tokens: 401_000 });
		assert.equal(w.model.summaries.length, 1);
	},

	"cap: thin mode off leaves the context alone": async (w) => {
		const pi = await w.pi("--thin-context", "30k");
		await pi.run("a", bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 27_000), bulk("MARKER_THREE", 25_000), { text: "ok", tokens: 500_000 });
		assert.equal(w.model.summaries.length, 0);
	},

	"cap: small models still use Pi's own compaction": async (w) => {
		const pi = await w.pi("--thin");
		await pi.run("a", bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 16_000), bulk("MARKER_THREE", 95_000), { text: "ok", tokens: 24_000 });
		const compactions = await pi.compactions();
		assert.equal(compactions.length, 1);
		assert.doesNotMatch(compactions[0].summary, /still in the session log/, "this one is Pi's");
		assertPaired(w.model.requests.at(-1));
	},

	"cap: a failed summary warns and the task goes on": async (w) => {
		const pi = await w.pi("--thin", "--thin-context", "30k");
		let failures = 0;
		w.model.onSummary = () => (failures++ === 0 ? { status: 400 } : null);
		const notes = await pi.run("a", bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 16_000), bulk("MARKER_THREE", 25_000), bash("echo next", 39_000), { text: "ok", tokens: 24_000 });
		assert.ok(notes.some((note) => /could not compact/.test(note)), notes.join("|"));
		assert.match(wholeRequest(w.model.requests[3]), /MARKER_ONE/, "nothing is dropped without a summary");
		assert.equal((await pi.compactions()).length, 1, "the next turn tries again");
	},

	"cap: Escape during a summary stops cleanly": async (w) => {
		const pi = await w.pi("--thin", "--thin-context", "30k");
		let started;
		const summarizing = new Promise((done) => (started = done));
		w.model.onSummary = async () => {
			started();
			await sleep(4_000);
			return null;
		};
		const run = await pi.start("a", bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 16_000), bulk("MARKER_THREE", 25_000));
		await within(10_000, "the summary to start", summarizing);
		const before = Date.now();
		await pi.rpc({ type: "abort" });
		await run.settled();
		assert.ok(Date.now() - before < 2_500, "abort must not wait for the summary");
		assert.equal((await pi.compactions()).length, 0);
		assert.equal(w.model.requests.length, 3);
		w.model.onSummary = null;
		await pi.run("carry on", { text: "fine", tokens: 5_000 });
		assertPaired(w.model.requests.at(-1));
	},

	"cap: a message sent during a summary is delivered": async (w) => {
		const pi = await w.pi("--thin", "--thin-context", "30k");
		let started;
		const summarizing = new Promise((done) => (started = done));
		w.model.onSummary = async () => {
			started();
			await sleep(800);
			return null;
		};
		const run = await pi.start("a", bulk("MARKER_ONE", 5_000), bulk("MARKER_TWO", 16_000), bulk("MARKER_THREE", 25_000), { text: "ok", tokens: 24_000 });
		await within(10_000, "the summary to start", summarizing);
		await pi.rpc({ type: "steer", message: "also check the STEERED thing" });
		await run.settled();
		const last = w.model.requests.at(-1);
		assert.match(wholeRequest(last), /STEERED/);
		assert.match(wholeRequest(last), /SUMMARY-1/);
		assertPaired(last);
	},

	"cap: resuming over the limit compacts after one request": async (w) => {
		let pi = await w.pi("--thin");
		await pi.run("a", bulk("MARKER_ONE", 1_000), bulk("MARKER_TWO", 12_000), bulk("MARKER_THREE", 23_000), { text: "ok", tokens: 34_000 });
		await pi.stop();
		pi = await w.pi("--continue", "--thin-context", "30k");
		await pi.run("b", { text: "ok", tokens: 35_000 });
		assert.match(wholeRequest(w.model.requests.at(-1)), /MARKER_ONE/);
		assert.equal(w.model.summaries.length, 1);
		await pi.run("c", { text: "ok", tokens: 24_000 });
		assert.doesNotMatch(wholeRequest(w.model.requests.at(-1)), /MARKER_ONE/);
	},

	"cap: works alongside a manual /compact": async (w) => {
		const pi = await w.pi("--thin", "--thin-context", "30k");
		await pi.run("a", bulk("MARKER_ONE", 1_000), bulk("MARKER_TWO", 2_000), bulk("MARKER_THREE", 3_000), { text: "ok", tokens: 4_000 });
		await pi.rpc({ type: "compact" });
		await pi.run("find", { tool: "log_search", args: { query: "MARKER_ONE", scope: "session" }, tokens: 4_000 });
		assert.match(w.lastTool(), /MARKER_ONE/, "what /compact dropped is searchable");
		const manual = w.model.summaries.length;
		await pi.run("b", bulk("MARKER_FOUR", 5_000), bulk("MARKER_FIVE", 25_000), { text: "ok", tokens: 24_000 });
		assert.equal(w.model.summaries.length, manual + 1);
		assert.match(wholeRequest(w.model.summaries.at(-1)), /SUMMARY-1/);
		assertPaired(w.model.requests.at(-1));
	},

	"files: session logs are never changed, index is private": async (w) => {
		w.seed("one", "old-session-1", [said("u1", "user", "quokka")]);
		const dir = join(w.agent, "sessions", "seed");
		const snapshot = () => readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8"), statSync(join(dir, name)).mtimeMs]);
		const before = snapshot();
		const pi = await w.pi("--thin");
		await pi.run("find", { tool: "log_search", args: { query: "quokka" } }, { tool: "log_read", args: { session: "old-session-1", entryId: "u1" } });
		assert.match(w.lastTool(), /quokka/);
		assert.deepEqual(snapshot(), before);
		assert.equal(statSync(join(w.agent, "thin")).mode & 0o777, 0o700);
		assert.equal(statSync(join(w.agent, "thin", "index.sqlite")).mode & 0o777, 0o600);
	},
};

const OPTIONS = { "cap: small models still use Pi's own compaction": { contextWindow: 100_000 } };

const filters = process.argv.slice(2);
const chosen = Object.entries(scenarios).filter(([name]) => filters.length === 0 || filters.some((word) => name.includes(word)));
let failed = 0;
const queue = [...chosen];
await Promise.all(
	Array.from({ length: PARALLEL }, async () => {
		for (let next; (next = queue.shift()); ) {
			const [name, scenario] = next;
			const started = Date.now();
			const w = await world(OPTIONS[name]);
			try {
				await within(40_000, "scenario", scenario(w));
				console.log(`ok    ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
			} catch (error) {
				failed += 1;
				console.log(`FAIL  ${name}\n      ${String(error.stack ?? error).split("\n").slice(0, 14).join("\n      ")}`);
			} finally {
				w.close();
			}
		}
	}),
);
console.log(`\n${chosen.length - failed}/${chosen.length} scenarios passed`);
process.exit(failed ? 1 : 0);
