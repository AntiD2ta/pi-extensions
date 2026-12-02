import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { childOf, harness, startParams } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

const appStop = [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]];
const tuiStop = (hostName: string) => [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-review"]];

test("App: stop kills the terminal, removes it, and keeps the session dir", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;

	const result = await h.call({ action: "stop", name: "review" });

	assert.deepEqual(h.calls().slice(before), appStop);
	assert.equal(childOf(result).status, "stopped");
	assert.ok(existsSync(child.sessionDir), "the session dir holds the result and stays");
	assert.match(result.content[0].text, /Stopped "review"/);
	assert.ok(result.content[0].text.includes(child.sessionDir));
});

test("TUI: stop sends ctrl+d, then closes the tab", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;
	const result = await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.calls().slice(before), tuiStop(child.hostName));
	assert.equal(childOf(result).status, "stopped");
});

test("nothing deletes the session dir of a child: stop and quit leave it", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const stopped = childOf(await h.call({ ...startParams, name: "stopped" }));
	await h.call({ action: "stop", name: "stopped" });
	const quitting = childOf(await h.call({ ...startParams, name: "quitting" }));

	await h.shutdown("quit");

	assert.deepEqual(h.sessionDirs().sort(), [stopped.sessionDir, quitting.sessionDir].sort());
	assert.ok(existsSync(stopped.sessionDir) && existsSync(quitting.sessionDir));
});

test("stop twice does nothing the second time", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	const calls = h.calls().length;
	const again = await h.call({ action: "stop", name: "review" });
	assert.equal(h.calls().length, calls);
	assert.match(again.content[0].text, /already stopped/);
});

test("stop ends an outlive child too, because the parent asked", async (t) => {
	const h = harness(t, "app");
	await h.call({ ...startParams, outlive: true });
	const before = h.calls().length;
	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.calls().slice(before), appStop);
});

const removal = {
	app: { command: "hc rm", missing: { code: 3, stderr: '{"error":{"kind":"not_found","message":"no terminal t-review"}}' }, other: { code: 1, stderr: "the terminal is still running\n" } },
	tui: { command: "herdr tab close", missing: { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' }, other: { code: 1, stderr: "server busy\n" } },
} as const;

const ending = {
	app: { command: "hc kill", missing: { code: 3, stderr: "not found\n" } },
	tui: { command: "herdr agent send-keys", missing: { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' } },
} as const;

for (const host of ["app", "tui"] as const) {
	test(`${host}: stop is silent about a record the host has already removed, and about a child that already ended`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].missing);
		h.hosts.respond(ending[host].command, ending[host].missing);
		const result = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(result).status, "stopped");
		assert.doesNotMatch(result.content[0].text, /problems|Could not/);
		assert.equal(result.isError, undefined);
	});

	test(`${host}: a command that is not found is no removal: words alone do not say the host has nothing`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		// The shell cannot find the binary: exit 127, and not the host's own answer that the child is gone.
		h.hosts.respond(removal[host].command, { code: 127, stderr: `sh: ${host === "app" ? "hc" : "herdr"}: command not found\n` });
		const failed = await h.call({ action: "stop", name: "review" });
		assert.equal(failed.isError, true);
		assert.match(failed.content[0].text, new RegExp(`Could not stop "review"[\\s\\S]*- ${removal[host].command} failed: .*command not found`));
		assert.equal(childOf(failed).status, "pending", "still running");
	});

	test(`${host}: a stop whose removal failed does not count: the child stays running and listed, and stop tries again`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].other);

		const failed = await h.call({ action: "stop", name: "review" });

		assert.equal(failed.isError, true);
		assert.match(failed.content[0].text, new RegExp(`Could not stop "review"[\\s\\S]*- ${removal[host].command} failed: `));
		assert.equal(childOf(failed).status, "pending", "still running");
		assert.match((await h.call({ action: "list" })).content[0].text, /^- review: pending/);
		assert.ok((await h.endedByWatcher()).length > 0, "and still on the watcher's list, so a dead parent cannot leave it running");

		// The host is better now.
		h.hosts.respond(removal[host].command, {});
		const again = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(again).status, "stopped");
		assert.match((await h.call({ action: "list" })).content[0].text, /No running subagents/);
		assert.deepEqual(h.stateFiles(), [], "nothing left for the watcher");
	});

	test(`${host}: a quit whose removal failed leaves the child on the watcher's list for it to finish`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await h.call({ ...startParams, name: "second" });
		h.hosts.respond(host === "app" ? "hc rm|second" : "herdr tab close|w1:t-second", removal[host].other);

		await h.shutdown("quit");

		// Only the child that could not be removed is still listed, and the watcher ends it once Pi is gone.
		const cleaned = await h.endedByWatcher();
		assert.ok(cleaned.length > 0 && cleaned.every((call) => call.join(" ").includes("second") || call.includes("w1:t-second")), JSON.stringify(cleaned));
		assert.equal(h.stateFiles().length, 1, "the list stays until the child is removed, for the watcher or the next one");
	});
}

test("what the host said about a failed stop is cut, so a flood of output does not reach the model", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc rm", { code: 1, stderr: "e".repeat(5000) });
	const failed = await h.call({ action: "stop", name: "review" });
	const line = failed.content[0].text.split("\n").find((text) => text.startsWith("- hc rm failed: ")) ?? "";
	assert.equal(line.length, "- ".length + 301, "the warning is 300 characters and an ellipsis");
	assert.ok(line.endsWith("…"));
});

test("stop only works on children this session started", async (t) => {
	const h = harness(t, "app");
	await assert.rejects(h.call({ action: "stop", name: "ghost" }), /no child named "ghost" in this session\. Known: none/);
	await assert.rejects(h.call({ action: "stop" }), /stop requires name/);
	assert.deepEqual(h.calls(), []);
});

test("a stopped child cannot be steered", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	await assert.rejects(h.call({ action: "steer", name: "review", message: "more" }), /"review" is stopped/);
});

test("list shows each child's host, place, session dir, outlive flag and last known status", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "other", outlive: true, profiles: [] }));
	writeSession(first.sessionDir, [user("x"), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	await h.call({ action: "stop", name: "other" });

	const result = await h.call({ action: "list", all: true });

	assert.equal(
		result.content[0].text,
		[
			`- review: complete, App terminal t-review, tools: read,grep,find,ls, outlive: false, session dir: ${first.sessionDir}`,
			`- other: stopped, App terminal t-other, tools: none, outlive: true, session dir: ${second.sessionDir}`,
		].join("\n"),
	);
	assert.deepEqual(result.details.children?.map((child) => [child.name, child.status]), [["review", "complete"], ["other", "stopped"]]);
});

test("list names the TUI tab and pane", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	assert.equal(
		(await h.call({ action: "list" })).content[0].text,
		`- review: pending, Herdr tab w1:t-review, pane w1:p-review, tools: read,grep,find,ls, outlive: false, session dir: ${child.sessionDir}`,
	);
});

test("list shows every child, however many, and all: true shows the stopped ones too", async (t) => {
	const h = harness(t, "app");
	for (let index = 0; index < 22; index++) await h.call({ ...startParams, name: `child${String(index).padStart(2, "0")}` });
	await h.call({ action: "stop", name: "child00" });
	const running = (await h.call({ action: "list" })).content[0].text.split("\n");
	assert.equal(running.length, 21);
	assert.match(running[0], /^- child01:/);
	assert.match(running[20], /^- child21:/);
	const every = (await h.call({ action: "list", all: true })).content[0].text.split("\n");
	assert.equal(every.length, 22);
	assert.match(every[0], /^- child00: stopped/);
	assert.ok(!every.some((line) => /older not shown/.test(line)));
});

test("a row of list is cut when it is too long, and the full record stays in details", async (t) => {
	const h = harness(t, "app");
	const tools = Array.from({ length: 60 }, (_, index) => `tool_number_${index}`);
	writeFileSync(join(h.agentDir, "subagent-profiles.json"), JSON.stringify({ profiles: { wide: { tools } } }));
	await h.call({ ...startParams, profiles: ["wide"] });
	const other = childOf(await h.call({ ...startParams, name: "other", profiles: [] }));

	const result = await h.call({ action: "list" });
	const [wide, plain] = result.content[0].text.split("\n");
	assert.equal(wide.length, 501, "500 characters and an ellipsis");
	assert.ok(wide.endsWith("…"));
	assert.ok(wide.startsWith("- review: pending, App terminal t-review, tools: tool_number_0,"));
	assert.equal(plain.includes(other.sessionDir), true, "a row of ordinary length is whole");
	assert.deepEqual(result.details.children?.[0].tools, tools);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: ending the session cleans up every child except the outlive one`, async (t) => {
		const h = harness(t, host);
		const first = childOf(await h.call(startParams));
		const second = childOf(await h.call({ ...startParams, name: "second" }));
		await h.call({ ...startParams, name: "keeper", outlive: true });
		const before = h.calls().length;

		await h.shutdown();

		const calls = h.calls().slice(before);
		assert.equal(calls.length, 4, "two commands for each of the two children, none for the outlive one");
		const forChild = (name: string, hostName: string) => calls.filter((call) => call.some((arg) => arg === hostName || arg === `t-${name}` || arg === `w1:t-${name}`));
		const stop = (name: string, hostName: string) => (host === "app" ? [["hc", "kill", `t-${name}`], ["hc", "rm", `t-${name}`]] : [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", `w1:t-${name}`]]);
		assert.deepEqual(forChild("review", first.hostName), stop("review", first.hostName));
		assert.deepEqual(forChild("second", second.hostName), stop("second", second.hostName));
		assert.deepEqual(h.stateFiles(), []);
		const listed = (await h.call({ action: "list", all: true })).details.children?.map((child) => [child.name, child.status]);
		assert.deepEqual(listed, [["review", "stopped"], ["second", "stopped"], ["keeper", "pending"]]);
	});

	test(`${host}: ending the session twice, or after stop, does not clean up again`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await h.call({ action: "stop", name: "review" });
		const calls = h.calls().length;
		await h.shutdown();
		await h.shutdown();
		assert.equal(h.calls().length, calls);
	});
}

test("ending the session survives a cleanup command that fails, and the child that could not be ended stays listed", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc kill", { code: 1, stderr: "the core is restarting" });
	await h.shutdown();
	assert.deepEqual(h.calls().slice(-2), appStop);
	assert.deepEqual((await h.endedByWatcher()).slice(0, 1), [["hc", "kill", "t-review"]], "it is still the watcher's to end");
});

test("the watcher is given exactly the running children it must end: not the outlive ones, and not the stopped ones", async (t) => {
	const h = harness(t, "app");
	assert.deepEqual(h.stateFiles(), [], "nothing is watched before the first child");
	await h.call({ ...startParams, name: "keeper", outlive: true });
	assert.deepEqual(h.stateFiles(), [], "an outlive child is never watched");
	await h.call(startParams);
	await h.call({ ...startParams, name: "second" });
	const [file] = h.stateFiles();
	assert.deepEqual(h.stateFiles(), [file], "one state file, and so one watcher, per process");
	await h.call({ action: "stop", name: "review" });

	assert.deepEqual(await h.endedByWatcher(), [["hc", "kill", "t-second"], ["hc", "rm", "t-second"]]);
});

test("the state file goes when the last watched child does", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.stateFiles(), []);
});

test("TUI: the watcher closes the tab and exits the agent of a child it must end", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	assert.deepEqual(await h.endedByWatcher(), tuiStop(child.hostName));
});

test("a child is on the watcher's list before the TUI agent is ready", async (t) => {
	const h = harness(t, "tui");
	const gate = h.hosts.gate("start");
	h.hosts.respond("herdr agent start", { gate });
	const starting = h.call(startParams);
	await until(() => h.stateFiles().length === 1);
	assert.ok(!h.calls().some((call) => call[2] === "prompt"), "the task has not been sent yet");
	assert.deepEqual((await h.endedByWatcher()).map((call) => call[2]), ["send-keys", "close"], "the tab it opened is on the list");
	h.hosts.open(gate);
	await starting;
});

test("reading a pending result leaves the child watched", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await h.call({ action: "result", name: "review" });
	assert.equal(h.stateFiles().length, 1);
});
