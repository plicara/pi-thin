#!/usr/bin/env node
/**
 * Live Pi RPC smoke check for pi-thin. No model call, no network.
 *
 * Spawns Pi in RPC mode with a temporary agent dir, an explicit extension
 * (-e) and a temporary skill (--skill), then drives /thin through RPC.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extensionPath = resolve(here, "..", "src", "index.ts");
const base = mkdtempSync(join(tmpdir(), "pi-thin-rpc-"));
const agentDir = join(base, "agent");
const cwd = join(base, "project");
const skillDir = join(base, "skills", "thin-test-skill");
mkdirSync(agentDir, { recursive: true });
mkdirSync(cwd, { recursive: true });
mkdirSync(skillDir, { recursive: true });
writeFileSync(
	join(skillDir, "SKILL.md"),
	"---\nname: thin-test-skill\ndescription: Test skill for pi-thin smoke check\n---\n\n# Thin test skill\n\nSay THIN_SKILL_OK.\n",
	"utf8",
);

const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_AGENT_DIR: agentDir };
delete env.PI_CODING_AGENT_SESSION_DIR;
delete env.PI_SESSION_FILE;
delete env.PI_SESSION_ID;

const args = [
	"--mode",
	"rpc",
	"--no-session",
	"-ne",
	"-e",
	extensionPath,
	"--skill",
	skillDir,
];
const child = spawn("pi", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

let stdoutBuffer = "";
let stderrText = "";
const lines = [];
const pending = new Map();
const waiters = [];
let exited = false;

function onLine(line) {
	if (!line.trim()) return;
	let record;
	try {
		record = JSON.parse(line);
	} catch {
		return;
	}
	lines.push(record);
	if (record.type === "response" && record.id && pending.has(record.id)) {
		const { resolve } = pending.get(record.id);
		pending.delete(record.id);
		resolve(record);
	}
	for (const waiter of [...waiters]) {
		if (waiter.predicate(record)) {
			waiters.splice(waiters.indexOf(waiter), 1);
			clearTimeout(waiter.timer);
			waiter.resolve(record);
		}
	}
}

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
	stdoutBuffer += chunk;
	let idx;
	while ((idx = stdoutBuffer.indexOf("\n")) >= 0) {
		const line = stdoutBuffer.slice(0, idx).replace(/\r$/, "");
		stdoutBuffer = stdoutBuffer.slice(idx + 1);
		onLine(line);
	}
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
	stderrText += chunk;
});
child.on("exit", () => {
	exited = true;
});

function send(record) {
	child.stdin.write(`${JSON.stringify(record)}\n`);
}

function request(record, timeoutMs = 15_000) {
	return new Promise((resolve, reject) => {
		const id = record.id ?? `req-${pending.size + 1}`;
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(new Error(`TIMEOUT waiting for response to ${JSON.stringify(record)}`));
		}, timeoutMs);
		pending.set(id, {
			resolve: (response) => {
				clearTimeout(timer);
				resolve(response);
			},
		});
		send({ ...record, id });
	});
}

function waitFor(predicate, label, timeoutMs = 10_000) {
	const existing = lines.find(predicate);
	if (existing) return Promise.resolve(existing);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			const index = waiters.findIndex((w) => w.timer === timer);
			if (index >= 0) waiters.splice(index, 1);
			reject(new Error(`TIMEOUT waiting for ${label}`));
		}, timeoutMs);
		waiters.push({ predicate, label, timer, resolve });
	});
}

function notifies() {
	return lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify").map((l) => l.message);
}

function assert(condition, message) {
	if (!condition) throw new Error(`ASSERT: ${message}`);
}

async function main() {
	const startup = await Promise.race([
		waitFor(
			(l) => l.type === "extension_ui_request" && l.method === "setStatus" && l.statusKey === "thin",
			"startup status",
			15_000,
		).catch(() => null),
		new Promise((resolve) => setTimeout(() => resolve(null), 300)),
	]);

	const commands1 = await request({ type: "get_commands", id: "c1" });
	assert(commands1.success, "get_commands failed");
	const names1 = commands1.data.commands.map((c) => c.name);
	assert(names1.includes("thin"), `thin command missing from ${JSON.stringify(names1)}`);
	assert(names1.includes("skill:thin-test-skill"), "test skill command missing before /thin on");

	// Status before enabling.
	const s0 = await request({ type: "prompt", message: "/thin status", id: "s0" });
	assert(s0.success && s0.data.disposition === "handled", "/thin status was not handled as an extension command");
	const offStatus = await waitFor(
		(l) => l.method === "notify" && typeof l.message === "string" && l.message.includes("thin mode: off"),
		"thin status off notification",
	);
	assert(offStatus.message.includes("active tools: read, bash, edit, write"), "initial active tools unexpected");

	// Enable.
	const on = await request({ type: "prompt", message: "/thin on", id: "on" });
	assert(on.success && on.data.disposition === "handled", "/thin on was not handled as an extension command");
	const onNotify = await waitFor(
		(l) => l.method === "notify" && typeof l.message === "string" && l.message.includes("Thin mode on"),
		"Thin mode on notification",
	);
	assert(onNotify.message.includes("Thin mode on"), "Thin mode on notification missing");

	const onStatus = await request({ type: "prompt", message: "/thin status", id: "s1on" });
	assert(onStatus.success && onStatus.data.disposition === "handled", "/thin status after on failed");
	const onStatusNotify = await waitFor(
		(l) => l.method === "notify" && typeof l.message === "string" && l.message.includes("thin mode: on"),
		"thin status on notification",
	);
	assert(
		onStatusNotify.message.includes("active tools: bash, log_search, log_read, log_list, context_status"),
		`on status missing thin tool loadout:\n${onStatusNotify.message}`,
	);
	assert(/system prompt chars: \d+/.test(onStatusNotify.message), "status did not report prompt chars");

	// Prompt sections should now be thin; this is also checked in unit tests
	// because RPC exposes commands, not the built prompt.
	const commands2 = await request({ type: "get_commands", id: "c2" });
	assert(commands2.success, "get_commands after /thin on failed");
	const names2 = commands2.data.commands.map((c) => c.name);
	assert(names2.includes("skill:thin-test-skill"), "slash skill command disappeared after /thin on");
	assert(names2.includes("thin"), "thin command disappeared after /thin on");

	// Off restores tools.
	const off = await request({ type: "prompt", message: "/thin off", id: "off" });
	assert(off.success && off.data.disposition === "handled", "/thin off was not handled as an extension command");
	const offStatus2 = await waitFor(
		(l) => l.method === "notify" && typeof l.message === "string" && l.message.includes("Thin mode off"),
		"thin off notification",
	);
	assert(offStatus2.message.includes("read, bash, edit, write"), `restored tools unexpected: ${offStatus2.message}`);

	const statusAgain = await request({ type: "prompt", message: "/thin status", id: "s2" });
	assert(statusAgain.success, "final /thin status failed");
	const finalStatus = await waitFor(
		(l) =>
			l.method === "notify" &&
			typeof l.message === "string" &&
			l.message.includes("thin mode: off") &&
			l.message.includes("active tools: read, bash, edit, write"),
		"final status",
	);
	assert(finalStatus, "final status not observed");

	console.log("PI-THIN RPC SMOKE: PASS");
	console.log(
		JSON.stringify(
			{
				commands: names1,
				normalizedStartupStatus: startup ? startup.statusText : null,
				thinOnStatus: onStatusNotify.message,
				thinOffMessage: offStatus2.message,
				skillStillAvailable: names2.includes("skill:thin-test-skill"),
				notifyCount: notifies().length,
			},
			null,
			2,
		),
	);
	child.stdin.end();
	await Promise.race([new Promise((r) => child.once("exit", r)), new Promise((r) => setTimeout(r, 3000))]);
	if (!exited) child.kill("SIGTERM");
}

main()
	.catch(async (error) => {
		console.error("PI-THIN RPC SMOKE: FAIL");
		console.error(String(error && error.stack ? error.stack : error));
		console.error("--- last records ---");
		for (const record of lines.slice(-12)) console.error(JSON.stringify(record));
		console.error("--- stderr ---");
		console.error(stderrText.slice(-4000));
		child.kill("SIGTERM");
		process.exitCode = 1;
	})
	.finally(() => {
		setTimeout(() => {
			try {
				if (!exited) child.kill("SIGKILL");
			} catch {}
			rmSync(base, { recursive: true, force: true });
		}, 200).unref();
	});
