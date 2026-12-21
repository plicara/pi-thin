#!/usr/bin/env node
/**
 * Standalone pi-thin: Pi's own command line with thin mode built in and its
 * own folder for settings, logins and sessions. Never uses ~/.pi/agent.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "@earendil-works/pi-coding-agent";
const UPDATE_COMMAND = "npm install -g git+https://github.com/plicara/pi-thin.git";

const args = process.argv.slice(2);

/** Would Pi's `update` try to update Pi itself? That copy belongs to pi-thin and is pinned. */
function updatesPiItself() {
	const words = [...args];
	const dirFlag = words.findIndex((word) => word === "--agent-dir" || word.startsWith("--agent-dir="));
	if (dirFlag >= 0) words.splice(dirFlag, words[dirFlag] === "--agent-dir" ? 2 : 1);
	if (words[0] !== "update") return false;
	const targets = words.slice(1).filter((word) => !["--force", "--approve", "-a", "--no-approve", "-na"].includes(word));
	return targets.length === 0 || targets.some((word) => ["self", "pi", "--self", "--all"].includes(word));
}

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));

let hostUrl;
try {
	hostUrl = import.meta.resolve(HOST);
} catch {
	console.error(`pi-thin needs its own copy of Pi, which is missing. Reinstall it with:\n  ${UPDATE_COMMAND}`);
	process.exit(1);
}

if (args[0] === "--version" || args[0] === "-v") {
	const own = readJson(new URL("../package.json", import.meta.url));
	console.log(`pi-thin ${own.version} (Pi ${readJson(new URL("../package.json", hostUrl)).version})`);
} else if (updatesPiItself()) {
	console.log(`pi-thin comes with a fixed version of Pi. To update both, run:\n  ${UPDATE_COMMAND}\nTo update installed extensions, run:\n  pi-thin update --extensions`);
} else {
	process.env.PI_CODING_AGENT_DIR = process.env.PI_THIN_DIR || join(homedir(), ".pi-thin", "agent");
	// These would point back at the normal Pi installation.
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	delete process.env.PI_PACKAGE_DIR;
	// The notice would offer to update a pinned Pi.
	process.env.PI_SKIP_VERSION_CHECK = "1";

	const host = await import(hostUrl);
	// Node does not run TypeScript from node_modules, so load it the way Pi loads extensions.
	const { createJiti } = createRequire(hostUrl)("jiti");
	const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
	const thinExtension = await createJiti(import.meta.url).import(entry, { default: true });
	await host.main(args, {
		extensionFactories: [{ name: "pi-thin", factory: (pi) => thinExtension(pi, { thinByDefault: true, host }) }],
	});
}
