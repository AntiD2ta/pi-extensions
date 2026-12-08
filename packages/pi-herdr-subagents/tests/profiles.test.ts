import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { agentDir, buildPiArgs, capabilityArgs, loadProfileFile, resolvePaths, resolveProfiles, type ProfileFile, trustedFolder } from "../profiles.ts";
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
			approve: true,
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

test("a Herdr child's command line ends with the flags that fix what it can use", () => {
	const flags = capabilityArgs(["read", "grep"], ["/e/one.ts", "builtin:codemode"]);
	assert.deepEqual(flags, ["--tools", "read,grep", "--no-skills", "--no-prompt-templates", "--no-extensions", "-e", "/e/one.ts", "-e", "builtin:codemode"]);
	const argv = buildPiArgs({ model: "m", thinking: "off", name: "n", sessionDir: "/d", approve: false, tools: ["read", "grep"], extensions: ["/e/one.ts", "builtin:codemode"], skills: [] });
	assert.deepEqual(argv.slice(argv.indexOf("--session-dir") + 2), flags);
	assert.deepEqual(capabilityArgs([], []).slice(0, 1), ["--no-tools"]);
});

test("a T3 child is left to find skills and prompt templates like a normal session, and is fixed in what else it can use", () => {
	assert.deepEqual(capabilityArgs(["read", "grep"], ["/e/one.ts"], { skillsAndTemplates: true }), ["--tools", "read,grep", "--no-extensions", "-e", "/e/one.ts"]);
	assert.deepEqual(capabilityArgs([], [], { skillsAndTemplates: true }), ["--no-tools", "--no-extensions"]);
});

test("a child gets --approve when its folder is trusted, and --no-approve when it is not", () => {
	const launch = { model: "m", thinking: "off", name: "n", sessionDir: "/d", tools: [], extensions: [], skills: [] };
	const argv = (approve: boolean) => buildPiArgs({ ...launch, approve });
	assert.equal(argv(true)[argv(true).indexOf("--thinking") + 2], "--approve");
	assert.equal(argv(false)[argv(false).indexOf("--thinking") + 2], "--no-approve");
	assert.ok(!argv(true).includes("--no-approve") && !argv(false).includes("--approve"));
});

test("an empty tool list becomes --no-tools", () => {
	const args = buildPiArgs({ model: "m", thinking: "off", name: "n", sessionDir: "/d", approve: false, tools: [], extensions: [], skills: [] });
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

const folderTrusted = (folder: string, dir?: string) => trustedFolder(folder, dir).trusted;

/** A folder, and its real path, which is how Pi's saved decisions name it. */
function folder(t: TestContext, ...below: string[]): string {
	const path = join(realpathSync(tempDir(t)), ...below);
	mkdirSync(path, { recursive: true });
	return path;
}

/** An agent dir whose trust.json holds `store`, as text or as data. */
function trustStore(t: TestContext, store: unknown): string {
	const dir = tempDir(t, "herdr-subagents-agent-");
	writeFileSync(join(dir, "trust.json"), typeof store === "string" ? store : JSON.stringify(store));
	return dir;
}

test("a folder Pi has a saved yes for is trusted, and so is one below it with no entry of its own", (t) => {
	const root = folder(t);
	const below = folder(t);
	const nested = join(root, "a", "b");
	mkdirSync(nested, { recursive: true });
	const agent = trustStore(t, { [root]: true });
	assert.equal(folderTrusted(root, agent), true);
	assert.equal(folderTrusted(nested, agent), true, "the closest entry is the parent's");
	assert.equal(folderTrusted(below, agent), false, "a folder beside it has no entry");
});

test("the closest entry decides, whatever the ones above it say", (t) => {
	const root = folder(t);
	const inner = join(root, "inner");
	const deep = join(inner, "deep");
	mkdirSync(deep, { recursive: true });
	assert.equal(folderTrusted(deep, trustStore(t, { [root]: true, [inner]: false })), false, "a no below a yes");
	assert.equal(folderTrusted(deep, trustStore(t, { [root]: false, [inner]: true })), true, "a yes below a no");
	assert.equal(folderTrusted(deep, trustStore(t, { [root]: true, [inner]: false, [deep]: true })), true, "the folder's own entry beats both");
});

test("a null entry is skipped, so the next one up decides", (t) => {
	const root = folder(t);
	const inner = join(root, "inner");
	mkdirSync(inner, { recursive: true });
	assert.equal(folderTrusted(inner, trustStore(t, { [root]: true, [inner]: null })), true);
	assert.equal(folderTrusted(inner, trustStore(t, { [root]: false, [inner]: null })), false);
	assert.equal(folderTrusted(inner, trustStore(t, { [inner]: null })), false, "and with nothing above it, there is no yes");
});

test("a folder with no entry on its way up is not trusted", (t) => {
	const dir = folder(t);
	assert.equal(folderTrusted(dir, trustStore(t, {})), false);
	assert.equal(folderTrusted(dir, trustStore(t, { "/somewhere/else": true })), false);
});

test("a yes for the root folder trusts every folder without a closer entry", (t) => {
	const dir = folder(t);
	assert.equal(folderTrusted(dir, trustStore(t, { "/": true })), true);
	assert.equal(folderTrusted(dir, trustStore(t, { "/": true, [dir]: false })), false);
});

test("a trust store that is missing, unreadable or malformed trusts nothing, even when it holds a yes for the folder", (t) => {
	const dir = folder(t);
	const yes = { [dir]: true };
	assert.equal(folderTrusted(dir, tempDir(t)), false, "no trust.json");
	const unreadable = tempDir(t);
	mkdirSync(join(unreadable, "trust.json"));
	assert.equal(folderTrusted(dir, unreadable), false, "trust.json is a directory");
	for (const store of ["", "{not json", "[]", "null", "7", JSON.stringify([yes]), JSON.stringify({ ...yes, other: "yes" }), JSON.stringify({ ...yes, other: 1 }), JSON.stringify({ ...yes, other: {} })]) {
		assert.equal(folderTrusted(dir, trustStore(t, store)), false, store);
	}
});

test("the folder is resolved to its real path first: a link to a trusted folder is trusted, and a link that is only named is not", (t) => {
	const real = folder(t, "real");
	const link = join(realpathSync(tempDir(t)), "link");
	symlinkSync(real, link);
	assert.equal(folderTrusted(link, trustStore(t, { [real]: true })), true, "the entry names the real path");
	assert.equal(folderTrusted(real, trustStore(t, { [link]: true })), false, "an entry for the link does not name the folder");
	assert.equal(folderTrusted(link, trustStore(t, { [link]: true })), false, "the link is resolved before it is looked up");
});

test("a folder that does not exist is not trusted", (t) => {
	const dir = folder(t);
	assert.equal(folderTrusted(join(dir, "gone"), trustStore(t, { [dir]: true })), false);
});

test("the real path the lookup used comes back with the answer, so that a child can be started in the very folder it was looked up for", (t) => {
	const real = folder(t, "real");
	const link = join(realpathSync(tempDir(t)), "link");
	symlinkSync(real, link);
	assert.deepEqual(trustedFolder(link, trustStore(t, { [real]: true })), { path: real, trusted: true });
	assert.deepEqual(trustedFolder(real, trustStore(t, {})), { path: real, trusted: false });
	const gone = join(real, "gone");
	assert.deepEqual(trustedFolder(gone, trustStore(t, { [real]: true })), { path: gone, trusted: false }, "a folder that is not there has no real path, and stays as given");
});

test("the trust store is read from the agent dir, and read again on every call", (t) => {
	const dir = folder(t);
	const agent = useProfiles(t, { profiles: {} });
	assert.equal(folderTrusted(dir), false);
	writeFileSync(join(agent, "trust.json"), JSON.stringify({ [dir]: true }));
	assert.equal(folderTrusted(dir), true);
	writeFileSync(join(agent, "trust.json"), JSON.stringify({ [dir]: false }));
	assert.equal(folderTrusted(dir), false);
});
