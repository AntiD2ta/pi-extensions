import assert from "node:assert/strict";
import { existsSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import { envelope } from "../acceptance.ts";
import { childOf, type Harness, harness, newSession, startParams } from "./harness.ts";
import { setEnv, touch, until, user, writeSession } from "./support.ts";

const piArgs = (sessionDir: string, extra: string[] = [], tools: string[] = ["--tools", "read,grep,find,ls"]) => [
	"--model", "provider/model",
	"--thinking", "high",
	"--approve",
	"--name", "review",
	"--session-dir", sessionDir,
	...tools,
	"--no-skills", "--no-prompt-templates", "--no-extensions",
	...extra,
];

test("App: start runs a background child under the caller and records its address", async (t) => {
	const h = harness(t, "app");
	const result = await h.call(startParams);
	const child = childOf(result);

	assert.deepEqual(h.calls(), [[
		"hc", "run", "--bg", "--json", "--name", child.hostName, "--cwd", h.cwd, "--no-notify", "--",
		"pi", ...piArgs(child.sessionDir, ["-e", h.paths.childExtension]),
		envelope("task", "Review src/x.ts"),
	]]);
	assert.equal(child.host, "app");
	assert.equal(child.address, "t-review");
	assert.equal(child.outlive, false);
	assert.equal(child.status, "pending");
	assert.deepEqual(child.tools, ["read", "grep", "find", "ls"]);
	assert.deepEqual(child.steers, []);
	assert.equal(result.details.action, "start");
	assert.match(result.content[0].text, /Started "review"/);
	assert.match(result.content[0].text, /t-review/);
	assert.ok(result.content[0].text.includes(child.sessionDir));
	assert.match(result.content[0].text, /Its result will arrive as a subagent-result message; do not poll\./);
});

test("a tool result keeps the child as it was, not as it becomes", async (t) => {
	const h = harness(t, "app");
	const started = await h.call(startParams);
	await h.call({ action: "steer", name: "review", message: "more" });
	assert.deepEqual(childOf(started).steers, []);
	assert.equal(childOf(started).round, 0);
});

test("App: the session dir is a fresh dir in the agent dir, named for the child, and the child cwd defaults to the caller's", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	assert.equal(dirname(child.sessionDir), join(h.agentDir, "subagents", "session-1"));
	assert.match(basename(child.sessionDir), /^review-[A-Za-z0-9]{6}$/);
	assert.ok(existsSync(child.sessionDir));
	assert.equal(child.cwd, h.cwd);
	const second = childOf(await h.call({ ...startParams, name: "other" }));
	assert.notEqual(second.sessionDir, child.sessionDir);
	assert.deepEqual(h.stateFiles().map((file) => dirname(file)), [join(h.agentDir, "subagents", ".watch")], "the watcher's state file is in a private dir under the agent dir");
	assert.equal(statSync(join(h.agentDir, "subagents", ".watch")).mode & 0o777, 0o700);
});

test("each parent session has its own folder of children, and the same name twice gets two dirs", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const other = h.load({ session: newSession("session-2") });
	const second = childOf(await other.call(startParams));
	assert.equal(dirname(first.sessionDir), join(h.agentDir, "subagents", "session-1"));
	assert.equal(dirname(second.sessionDir), join(h.agentDir, "subagents", "session-2"));
	assert.notEqual(basename(first.sessionDir), basename(second.sessionDir));
});

test("App: a relative cwd resolves against the caller's cwd", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, cwd: "packages/x" }));
	assert.equal(child.cwd, join(h.cwd, "packages", "x"));
	assert.deepEqual(h.calls()[0].slice(6, 8), ["--cwd", join(h.cwd, "packages", "x")]);
});

test("a cwd that starts with ~/ is expanded", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, cwd: "~/proj" }));
	assert.equal(child.cwd, join(process.env.HOME ?? "", "proj"));
});

test("App: launches add --no-notify, because the extension owns the wake", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ ...startParams, name: "keeper", outlive: true });
	for (const argv of h.calls()) {
		assert.ok(argv.indexOf("--no-notify") > 0 && argv.indexOf("--no-notify") < argv.indexOf("--"), argv.join(" "));
	}
});

test("start hands the child to a background monitor right away", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await until(() => h.waits().length >= 1);
	assert.deepEqual(h.waits()[0], ["hc", "wait", "t-review", "--json", "--timeout", "240"]);
});

test("App: outlive adds --outlive-parent", async (t) => {
	const h = harness(t, "app");
	const result = await h.call({ ...startParams, outlive: true });
	assert.equal(childOf(result).outlive, true);
	assert.deepEqual(h.calls()[0].slice(0, 11), ["hc", "run", "--bg", "--json", "--name", childOf(result).hostName, "--cwd", h.cwd, "--no-notify", "--outlive-parent", "--"]);
});

test("extensions load in order: child extensions, profile extensions, then requested ones; skills follow", async (t) => {
	const h = harness(t, "app");
	const requested = join(h.cwd, "mine.ts");
	const skill = join(h.cwd, "skills", "x");
	touch(requested);
	touch(join(skill, "SKILL.md"));
	const child = childOf(await h.call({ ...startParams, profiles: ["repository", "research", "classifier"], extensions: ["mine.ts"], skills: ["skills/x"] }));
	const argv = h.calls()[0];
	assert.deepEqual(argv.slice(argv.indexOf("--no-extensions") + 1, -1), [
		"-e", h.paths.childExtension,
		"-e", h.paths.researchExtension,
		"-e", "builtin:codemode",
		"-e", requested,
		"--skill", skill,
	]);
	assert.deepEqual(child.tools, ["read", "grep", "find", "ls", "web_search", "fetch_content", "codemode"]);
});

test("empty profiles start a child with no tools", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, profiles: [] }));
	const argv = h.calls()[0];
	assert.ok(argv.includes("--no-tools"));
	assert.ok(!argv.includes("--tools"));
	assert.deepEqual(child.tools, []);
	assert.match((await h.call({ action: "list" })).content[0].text, /tools: none/);
});

// Text a child's input would act on if it came first: a bullet or option, a file, a bash command, a slash command.
const risky = ["- check the list\n- then report", "--help", "@/etc/passwd", "!rm -rf /", "/new"];

for (const task of risky) {
	test(`App: the task ${JSON.stringify(task)} reaches the child inside the envelope, so it is read as text`, async (t) => {
		const h = harness(t, "app");
		await h.call({ ...startParams, task });
		assert.equal(h.calls()[0].at(-1), `<subagent-task from="parent">${task}</subagent-task>`);
		assert.notEqual(h.calls()[0].at(-2), "--", "the dash rule is no longer needed");
	});

	test(`TUI: the task ${JSON.stringify(task)} is typed inside the envelope, so it is not a command`, async (t) => {
		const h = harness(t, "tui");
		await h.call({ ...startParams, task });
		assert.equal(h.calls()[2].at(-1), `<subagent-task from="parent">${task}</subagent-task>`);
		assert.equal(h.calls()[2].length, 5, "no -- before the text either");
	});
}

test("TUI: start opens an unfocused tab, starts pi in its pane, then prompts the task", async (t) => {
	const h = harness(t, "tui");
	const result = await h.call(startParams);
	const child = childOf(result);

	assert.deepEqual(h.calls(), [
		["herdr", "tab", "create", "--workspace", "w1", "--cwd", h.cwd, "--label", "review", "--no-focus"],
		["herdr", "agent", "start", child.hostName, "--kind", "pi", "--pane", "w1:p-review", "--timeout", "120000", "--", ...piArgs(child.sessionDir, ["-e", h.paths.childExtension])],
		["herdr", "agent", "prompt", child.hostName, envelope("task", "Review src/x.ts")],
	]);
	assert.equal(child.host, "tui");
	assert.equal(child.tabId, "w1:t-review");
	assert.equal(child.paneId, "w1:p-review");
	assert.equal(child.address, undefined);
	assert.match(result.content[0].text, /w1:t-review/);
});

test("TUI: outlive changes nothing on the command line", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call({ ...startParams, outlive: true }));
	assert.equal(child.outlive, true);
	assert.equal(h.calls().length, 3);
});

test("TUI: HERDR_BIN_PATH picks the herdr binary and no workspace flag is sent without HERDR_WORKSPACE_ID", async (t) => {
	const h = harness(t, "tui");
	setEnv(t, { HERDR_BIN_PATH: h.hosts.extraBinary("my-herdr"), HERDR_WORKSPACE_ID: undefined });
	await h.call(startParams);
	const calls = h.calls();
	assert.deepEqual(calls.map((call) => call[0]), ["my-herdr", "my-herdr", "my-herdr"]);
	assert.deepEqual(calls[0], ["my-herdr", "tab", "create", "--cwd", h.cwd, "--label", "review", "--no-focus"]);
});

test("TUI: a name must start with a letter", async (t) => {
	const h = harness(t, "tui");
	await assert.rejects(h.call({ ...startParams, name: "1review" }), /Herdr agent names must start with a letter/);
	assert.deepEqual(h.calls(), []);
});

test("App: a name may start with a digit", async (t) => {
	const h = harness(t, "app");
	assert.equal(childOf(await h.call({ ...startParams, name: "1review" })).name, "1review");
});

const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
	["no name", { name: undefined }, /start requires name/],
	["an uppercase name", { name: "Review" }, /invalid name "Review"/],
	["a name with a space", { name: "re view" }, /invalid name/],
	["a name that starts with a dash", { name: "-review" }, /invalid name/],
	["a name over 32 characters", { name: "a".repeat(33) }, /invalid name/],
	["no task", { task: undefined }, /start requires task/],
	["an empty task", { task: "" }, /start requires task/],
	["no model", { model: undefined }, /start requires model/],
	["no thinking level", { thinking: undefined }, /start requires thinking/],
	["no profiles", { profiles: undefined }, /start requires profiles \(use \[\] for no tools\)/],
	["an unknown profile", { profiles: ["repository", "nope"] }, /unknown profile "nope"\. Valid profiles: advisor, repository, research, classifier/],
	["a missing extension", { extensions: ["/missing/ext.ts"] }, /extension not found: \/missing\/ext\.ts/],
	["a missing skill", { skills: ["/missing/skill"] }, /skill not found: \/missing\/skill/],
];

for (const host of ["app", "tui"] as const) {
	for (const [label, change, message] of invalid) {
		test(`${host}: start refuses ${label} before touching the host`, async (t) => {
			const h = harness(t, host);
			await assert.rejects(h.call({ ...startParams, ...change }), message);
			assert.deepEqual(h.calls(), []);
			assert.deepEqual(h.stateFiles(), []);
			assert.deepEqual(h.sessionDirs(), [], "no session dir is left behind");
			assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
		});
	}
}

test("a missing profile-file child extension refuses the start and names the path", async (t) => {
	const h = harness(t, "app");
	rmSync(h.paths.childExtension);
	await assert.rejects(h.call(startParams), new RegExp(`extension not found: ${h.paths.childExtension.replaceAll("/", "\\/")}`));
	assert.deepEqual(h.calls(), []);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a name that is already running is refused, and free again after stop`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await assert.rejects(h.call(startParams), /"review" is already running/);
		await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(await h.call(startParams)).name, "review");
	});
}

test("App: when hc run fails the error carries its message and no child is left behind", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { code: 1, stderr: "name already in use\n" });
	await assert.rejects(h.call(startParams), /hc run failed: name already in use/);
	assert.deepEqual(h.sessionDirs(), [], "the session dir was empty, so it is removed");
	assert.deepEqual(h.stateFiles(), []);
	assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
});

test("a failing host command reports stderr first, then stdout, then the exit code", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { code: 1, stdout: "from stdout", stderr: "from stderr" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: from stderr");
	h.hosts.respond("hc run", { code: 1, stdout: "from stdout" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: from stdout");
	h.hosts.respond("hc run", { code: 2 });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: exit 2");
});

test("App: an answer without an address kills and removes the possibly started terminal by name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { stdout: "started" });
	await assert.rejects(h.call(startParams), /returned no address/);
	const hostName = h.calls()[0][h.calls()[0].indexOf("--name") + 1];
	assert.match(hostName, /^review-[0-9a-f]{6}$/);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	assert.deepEqual(h.sessionDirs(), []);
});

test("App: a terminal the cleanup does not find does not hide the start error", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { stdout: "started" });
	h.hosts.respond("hc kill", { code: 3, stderr: "not found\n" });
	h.hosts.respond("hc rm", { code: 3, stderr: "not found\n" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run returned no address: started");
	const hostName = h.calls()[0][h.calls()[0].indexOf("--name") + 1];
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]], "the removal is tried even when the kill found nothing");
});

test("App: a failed start keeps a session dir that holds a partial session", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("run");
	h.hosts.respond("hc run", { gate, code: 1, stderr: "boom\n" });
	const failed = assert.rejects(h.call(startParams), /hc run failed: boom/);
	await until(() => h.sessionDirs().length === 1);
	const [dir] = h.sessionDirs();
	// The child got far enough to write its session before the host reported the failure.
	const file = writeSession(dir, [user("task")]);
	h.hosts.open(gate);
	await failed;
	assert.deepEqual(h.sessionDirs(), [dir]);
	assert.ok(existsSync(file));
});

test("App: a failed start does not trip over a session dir that is already gone", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("run");
	h.hosts.respond("hc run", { gate, code: 1, stderr: "boom\n" });
	const failed = assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: boom");
	await until(() => h.sessionDirs().length === 1);
	rmSync(h.sessionDirs()[0], { recursive: true });
	h.hosts.open(gate);
	await failed;
	assert.deepEqual(h.sessionDirs(), []);
});

test("TUI: when herdr agent start fails the tab is closed and no child is left behind", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_not_ready/);
	assert.deepEqual(h.calls().map((call) => call.slice(0, 3)).slice(1), [["herdr", "agent", "start"], ["herdr", "tab", "close"]]);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.sessionDirs(), []);
	assert.deepEqual(h.stateFiles(), []);
});

// The rollback closes the tab through the same cleanup the child's end uses, which never throws and tolerates a tab that is gone.
for (const [label, close] of [
	["is already gone", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' }],
	["cannot be closed", { code: 1, stderr: "server busy\n" }],
] as const) {
	test(`TUI: a tab that ${label} when a failed agent start is rolled back does not hide the start error`, async (t) => {
		const h = harness(t, "tui");
		h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
		h.hosts.respond("herdr tab close", close);
		await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_not_ready/);
		assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
		assert.deepEqual(h.stateFiles(), []);
	});

	test(`TUI: a tab that ${label} when an unusable tab answer is rolled back does not hide the start error`, async (t) => {
		const h = harness(t, "tui");
		h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review" } } }) });
		h.hosts.respond("herdr tab close", close);
		await assert.rejects(h.call(startParams), /herdr tab create returned no tab and pane ids/);
		assert.deepEqual(h.calls().slice(1), [["herdr", "tab", "close", "w1:t-review"]]);
	});
}

/** What herdr says while the new tab's shell is not ready yet. */
const paneBusy = (attempt: number) => ({
	code: 1,
	stderr: JSON.stringify({ error: { code: "agent_pane_busy", message: `agent target pane w1:p-review is not an available shell (attempt ${attempt})` } }),
});
const startCalls = (h: Harness) => h.calls().filter((call) => call[2] === "start").length;

test("TUI: a pane whose shell is not ready is asked again, and the child starts once it is", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [paneBusy(1), paneBusy(2), {}]);
	const child = childOf(await h.call(startParams));
	assert.deepEqual(h.calls().map((call) => call.slice(0, 3)), [
		["herdr", "tab", "create"],
		["herdr", "agent", "start"],
		["herdr", "agent", "start"],
		["herdr", "agent", "start"],
		["herdr", "agent", "prompt"],
	]);
	assert.equal(child.status, "pending");
	assert.equal(h.stateFiles().length, 1, "the child is on the watcher's list");
});

test("TUI: a pane that stays busy fails the start with the last error, and the tab is closed", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [1, 2, 3, 4, 5, 6].map(paneBusy));
	await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_pane_busy.*\(attempt 5\)/);
	assert.equal(startCalls(h), 5, "five attempts and no more");
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.sessionDirs(), []);
	assert.deepEqual(h.stateFiles(), []);
	assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
});

test("TUI: an error other than a busy pane is not retried", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [{ code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' }, {}]);
	await assert.rejects(h.call(startParams), /agent_not_ready/);
	assert.equal(startCalls(h), 1);
});

test("TUI: a start that succeeded is not asked again, whatever its output says", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [{ stdout: '{"note":"agent_pane_busy a moment ago"}' }, paneBusy(2)]);
	await h.call(startParams);
	assert.equal(startCalls(h), 1);
});

test("TUI: an abort while the pane is busy ends the wait, starts nothing more, and closes the tab", async (t) => {
	const h = harness(t, "tui", { timing: { retryMs: 60_000 } });
	h.hosts.respond("herdr agent start", paneBusy(1));
	const controller = new AbortController();
	const aborted = assert.rejects(h.call(startParams, controller.signal), /abort/i);
	await until(() => startCalls(h) === 1);
	controller.abort();
	await aborted;
	assert.equal(startCalls(h), 1);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.stateFiles(), []);
});

test("TUI: when the prompt fails the tab is closed too", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent prompt", { code: 1, stderr: "agent_blocked" });
	await assert.rejects(h.call(startParams), /herdr agent prompt failed: agent_blocked/);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
});

for (const [label, answer, closed] of [
	["no ids", {}, []],
	["no pane id", { result: { tab: { tab_id: "w1:t-review" } } }, [["herdr", "tab", "close", "w1:t-review"]]],
	["no tab id", { result: { root_pane: { pane_id: "w1:p-review" } } }, []],
] as const) {
	test(`TUI: a tab answer with ${label} stops the start before any agent runs, and closes a tab that was made`, async (t) => {
		const h = harness(t, "tui");
		h.hosts.respond("herdr tab create", { stdout: JSON.stringify(answer) });
		await assert.rejects(h.call(startParams), /herdr tab create returned no tab and pane ids/);
		assert.equal(h.calls().filter((call) => call[2] === "start").length, 0, "no agent runs");
		assert.deepEqual(h.calls().slice(1), closed);
	});
}

test("a child that is still starting is not on the watcher's list until the host has made it", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("slow");
	h.hosts.respond("hc run|slow", { gate, stdout: '{"address":"t-slow"}' });
	const slow = h.call({ ...startParams, name: "slow" });
	await until(() => h.calls().length === 1);
	await h.call({ ...startParams, name: "fast" });
	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")), ["hc kill t-fast", "hc rm t-fast"], "only the child the host has made is on the list");
	h.hosts.open(gate);
	await slow;
	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")).sort(), ["hc kill t-fast", "hc kill t-slow", "hc rm t-fast", "hc rm t-slow"]);
});
