import test from "node:test";
import assert from "node:assert/strict";

import {
	THIN_MODE_CUSTOM_TYPE,
	THIN_TOOL_NAMES,
	applyThinPromptOptions,
	buildThinPrompt,
	findThinModeState,
} from "../src/thin-mode.ts";

test("findThinModeState reads the latest custom entry and validates saved tools", () => {
	assert.equal(findThinModeState([]), null);
	assert.equal(findThinModeState(undefined), null);
	const entries = [
		{ type: "message", id: "m1" },
		{ type: "custom", customType: "other", data: { enabled: false } },
		{ type: "custom", customType: THIN_MODE_CUSTOM_TYPE, data: { enabled: true, savedTools: ["bash", "read"] } },
		{ type: "custom", customType: THIN_MODE_CUSTOM_TYPE, data: { enabled: false, savedTools: ["bash", 42] } },
	];
	const state = findThinModeState(entries);
	assert.deepEqual(state, { enabled: false, savedTools: ["bash"] });
	const last = findThinModeState(entries.slice(0, 3));
	assert.deepEqual(last, { enabled: true, savedTools: ["bash", "read"] });
	assert.deepEqual(findThinModeState([{ type: "custom", customType: THIN_MODE_CUSTOM_TYPE }]), { enabled: false });
});

test("buildThinPrompt is short, descriptive, lists tools, and has no workflow/rules", () => {
	const prompt = buildThinPrompt(
		[...THIN_TOOL_NAMES],
		{
			bash: "run shell commands",
			log_search: "search raw session history",
			log_read: "read raw session entries",
			log_list: "list indexed sessions",
			context_status: "see context usage",
		},
	);
	assert.match(prompt, /minimal framework/);
	assert.match(prompt, /- bash: run shell commands/);
	assert.match(prompt, /log_search/);
	assert.match(prompt, /context_status/);
	assert.match(prompt, /reply without calling a tool/);
	const words = prompt.split(/\s+/).filter(Boolean).length;
	assert.ok(words < 200, `thin prompt should stay short; got ${words} words`);
	assert.doesNotMatch(prompt, /documentation|workflow|checklist|rules|skill/i);
	assert.equal(buildThinPrompt([], {}).includes("- (none)"), true);
});

test("applyThinPromptOptions swaps the prompt and hides docs/rules/skills/sections while preserving context", () => {
	const options = {
		customPrompt: "OLD PROMPT",
		selectedTools: ["read", "bash", "edit", "write", "log_search", "log_read", "log_list", "context_status", "hidden_tool"],
		hiddenTools: ["hidden_tool"],
		toolSnippets: {
			bash: "run shell commands",
			log_search: "search raw session history",
			log_read: "read raw session entries",
			log_list: "list indexed sessions",
			context_status: "see context usage",
		},
		toolGuidelines: { read: ["Use read for files"] },
		promptGuidelines: ["Be concise", "Show paths"],
		sections: { extra: "<extra>rules</extra>", tools_section: "old" },
		appendSystemPrompt: "",
		skills: [{ name: "skill-a", description: "a skill", filePath: "/tmp/skill-a/SKILL.md" }],
		contextFiles: [{ path: "AGENTS.md", content: "Keep me" }],
		cwd: "/work/project",
	};
	const returned = applyThinPromptOptions(options);
	assert.equal(returned, options);
	assert.match(options.customPrompt, /minimal framework/);
	assert.ok(options.customPrompt.includes("- bash: run shell commands"));
	assert.ok(!options.customPrompt.includes("hidden_tool"));
	assert.deepEqual(options.skills, []);
	assert.deepEqual(options.toolGuidelines, {});
	assert.deepEqual(options.promptGuidelines, []);
	assert.deepEqual(options.sections, {});
	assert.deepEqual(options.contextFiles, [{ path: "AGENTS.md", content: "Keep me" }]);
	assert.equal(options.appendSystemPrompt, "");
	assert.deepEqual(options.selectedTools.includes("bash"), true);
	assert.doesNotMatch(options.customPrompt, /Pi documentation|Use read for files|skill-a/i);
});

test("applyThinPromptOptions handles empty collections", () => {
	const options = { selectedTools: ["bash"], toolSnippets: undefined, skills: [], sections: {} };
	applyThinPromptOptions(options);
	assert.match(options.customPrompt, /- bash: run shell commands/);
});
