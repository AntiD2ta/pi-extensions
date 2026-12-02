import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { agentDir, buildPiArgs, capabilityArgs, loadProfileFile, resolvePaths, resolveProfiles, type ProfileFile } from "../profiles.ts";
import { setEnv, tempDir, touch, useProfiles } from "./support.ts";

const file: ProfileFile = {
	profiles: {
		advisor: { tools: [] },
		repository: { tools: ["read", "grep", "find", "ls"] },
		implementation: { tools: ["read", "grep", "find", "ls", "edit", "write"] },
		research: { tools: ["web_search", "fetch_content"], extensions: ["~/ext/web.ts"] },
		classifier: { tools: ["read", "codemode"], extensions: ["builtin:codemode"] },
		shell: { tools: ["bash"] },
	},
};

test("profiles add up: tools are the de-duplicated union in order", (t) => {
	setEnv(t, { HOME: tempDir(t) });
	touch(join(process.env.HOME ?? "", "ext", "web.ts"));
	const resolved = resolveProfiles(file, ["repository", "implementation", "research", "shell"], "/base");
	assert.deepEqual(resolved.tools, ["read", "grep", "find", "ls", "edit", "write", "web_search", "fetch_content", "bash"]);
});

test("no profiles and the advisor profile both give a child no tools", () => {
	assert.deepEqual(resolveProfiles(file, [], "/base"), { tools: [], extensions: [] });
	assert.deepEqual(resolveProfiles(file, ["advisor"], "/base"), { tools: [], extensions: [] });
});

test("an unknown profile is refused and the valid names are listed", () => {
	assert.throws(
		() => resolveProfiles(file, ["repository", "nope"], "/base"),
		/unknown profile "nope"\. Valid profiles: advisor, repository, implementation, research, classifier, shell/,
	);
});

test("names inherited from Object are not profiles", () => {
	assert.throws(() => resolveProfiles(file, ["constructor"], "/base"), /unknown profile "constructor"/);
});

test("profile extensions expand ~/ and are de-duplicated across profiles", (t) => {
	const home = tempDir(t);
	setEnv(t, { HOME: home });
	const web = touch(join(home, "ext", "web.ts"));
	const twice: ProfileFile = { profiles: { a: { tools: [], extensions: ["~/ext/web.ts"] }, b: { tools: [], extensions: [web] } } };
	assert.deepEqual(resolveProfiles(twice, ["a", "b"], "/base").extensions, [web]);
});

test("a missing profile extension refuses the start and names the expanded path", (t) => {
	const home = tempDir(t);
	setEnv(t, { HOME: home });
	assert.throws(() => resolveProfiles(file, ["research"], "/base"), (error: Error) => {
		assert.equal(error.message, `extension not found: ${join(home, "ext", "web.ts")}`);
		return true;
	});
});

test("builtin: entries pass through without a filesystem check", () => {
	assert.deepEqual(resolveProfiles(file, ["classifier"], "/base"), { tools: ["read", "codemode"], extensions: ["builtin:codemode"] });
});

test("only a leading ~/ is expanded", (t) => {
	setEnv(t, { HOME: tempDir(t) });
	assert.throws(() => resolvePaths(["~other/x.ts", "a/~/b.ts"], "/base", "skill"), (error: Error) => {
		assert.equal(error.message, "skill not found: /base/~other/x.ts, /base/a/~/b.ts");
		return true;
	});
});

test("relative paths resolve against the given base and every missing path is named", (t) => {
	const base = tempDir(t);
	const present = touch(join(base, "skills", "a", "SKILL.md"));
	assert.deepEqual(resolvePaths(["skills/a/SKILL.md"], base, "skill"), [present]);
	assert.throws(() => resolvePaths(["skills/a/SKILL.md", "gone.md", "also-gone.md"], base, "skill"), (error: Error) => {
		assert.equal(error.message, `skill not found: ${join(base, "gone.md")}, ${join(base, "also-gone.md")}`);
		return true;
	});
});

test("pi argv carries the fixed flags, then tools, then extensions, then skills", () => {
	assert.deepEqual(
		buildPiArgs({
			model: "openrouter/anthropic/claude-sonnet-5.5",
			thinking: "max",
			name: "review",
			sessionDir: "/tmp/pi-herdr-subagents/review-x1",
			tools: ["read", "grep"],
			extensions: ["/e/one.ts", "builtin:codemode"],
			skills: ["/s/a"],
		}),
		[
			"--model", "openrouter/anthropic/claude-sonnet-5.5",
			"--thinking", "max",
			"--approve",
			"--name", "review",
			"--session-dir", "/tmp/pi-herdr-subagents/review-x1",
			"--tools", "read,grep",
			"--no-skills", "--no-prompt-templates", "--no-extensions",
			"-e", "/e/one.ts", "-e", "builtin:codemode",
			"--skill", "/s/a",
		],
	);
});

test("Herdr children and T3 instances share one builder for the flags that fix what a child can use", () => {
	const flags = capabilityArgs(["read", "grep"], ["/e/one.ts", "builtin:codemode"]);
	assert.deepEqual(flags, ["--tools", "read,grep", "--no-skills", "--no-prompt-templates", "--no-extensions", "-e", "/e/one.ts", "-e", "builtin:codemode"]);
	const argv = buildPiArgs({ model: "m", thinking: "off", name: "n", sessionDir: "/d", tools: ["read", "grep"], extensions: ["/e/one.ts", "builtin:codemode"], skills: [] });
	assert.deepEqual(argv.slice(argv.indexOf("--session-dir") + 2), flags);
	assert.deepEqual(capabilityArgs([], []).slice(0, 1), ["--no-tools"]);
});

test("an empty tool list becomes --no-tools", () => {
	const args = buildPiArgs({ model: "m", thinking: "off", name: "n", sessionDir: "/d", tools: [], extensions: [], skills: [] });
	assert.deepEqual(args.slice(args.indexOf("--session-dir") + 2), ["--no-tools", "--no-skills", "--no-prompt-templates", "--no-extensions"]);
});

test("the agent dir is PI_CODING_AGENT_DIR, expanded, or ~/.pi/agent", (t) => {
	const home = tempDir(t);
	setEnv(t, { HOME: home, PI_CODING_AGENT_DIR: undefined });
	assert.equal(agentDir(), join(home, ".pi", "agent"));
	setEnv(t, { PI_CODING_AGENT_DIR: "~/custom" });
	assert.equal(agentDir(), join(home, "custom"));
	setEnv(t, { PI_CODING_AGENT_DIR: "/abs/agent" });
	assert.equal(agentDir(), "/abs/agent");
});

test("the profile file is read from the agent dir on every call", (t) => {
	const dir = useProfiles(t, { profiles: { one: { tools: ["read"] } } });
	assert.deepEqual(Object.keys(loadProfileFile().profiles), ["one"]);
	writeFileSync(join(dir, "subagent-profiles.json"), JSON.stringify({ profiles: { two: { tools: [] } } }));
	assert.deepEqual(Object.keys(loadProfileFile().profiles), ["two"]);
});

test("the profile file keeps childExtensions and the t3 section", (t) => {
	useProfiles(t, {
		childExtensions: ["~/a.ts"],
		profiles: { one: { tools: ["read"], extensions: ["~/b.ts"] } },
		t3: { base: "pi", instances: { "pi-one": ["one"] } },
	});
	assert.deepEqual(loadProfileFile(), {
		childExtensions: ["~/a.ts"],
		profiles: { one: { tools: ["read"], extensions: ["~/b.ts"] } },
		t3: { base: "pi", instances: { "pi-one": ["one"] } },
	});
});

test("an unreadable or malformed profile file is reported with its path", (t) => {
	const dir = tempDir(t);
	const path = join(dir, "subagent-profiles.json");
	assert.throws(() => loadProfileFile(dir), new RegExp(`cannot read profile file ${path.replaceAll("/", "\\/")}`));
	const cases: Array<[string, RegExp]> = [
		["{not json", /cannot read profile file/],
		["[]", /"profiles" must be an object/],
		[JSON.stringify({ profiles: { a: { tools: "read" } } }), /profile "a" needs a "tools" array of strings/],
		[JSON.stringify({ profiles: { a: { tools: [], extensions: [1] } } }), /profile "a": "extensions" must be an array of strings/],
		[JSON.stringify({ profiles: {}, childExtensions: "x" }), /"childExtensions" must be an array of strings/],
		[JSON.stringify({ profiles: {}, t3: { base: "pi" } }), /"t3" needs a "base" string and an "instances" object/],
		[JSON.stringify({ profiles: {}, t3: { base: "pi", instances: { x: "one" } } }), /t3 instance "x" must be an array of profile names/],
	];
	for (const [content, pattern] of cases) {
		writeFileSync(path, content);
		assert.throws(() => loadProfileFile(dir), pattern, content);
	}
});
