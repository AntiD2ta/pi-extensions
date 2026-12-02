import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import { childOf, harness, startParams } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

const appStop = (name: string) => [["hc", "kill", name], ["hc", "rm", `t-${name}`]];
const tuiStop = (name: string) => [["herdr", "agent", "send-keys", name, "ctrl+d"], ["herdr", "tab", "close", `w1:t-${name}`]];

test("App: stop kills the terminal, removes it, and keeps the session dir", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;

	const result = await h.call({ action: "stop", name: "review" });

	assert.deepEqual(h.calls().slice(before), appStop("review"));
	assert.equal(childOf(result).status, "stopped");
	assert.ok(existsSync(child.sessionDir), "the session dir holds the result and stays");
	assert.match(result.content[0].text, /Stopped "review"/);
	assert.ok(result.content[0].text.includes(child.sessionDir));
});

test("TUI: stop sends ctrl+d, then closes the tab", async (t) => {
	const h = harness(t, "tui");
	await h.call(startParams);
	const before = h.calls().length;
	const result = await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.calls().slice(before), tuiStop("review"));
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
	assert.deepEqual(h.calls().slice(before), appStop("review"));
});

test("stop still marks the child stopped when a cleanup command fails, and says what failed", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc kill", { code: 1, stderr: "no such terminal\n" });
	const result = await h.call({ action: "stop", name: "review" });
	assert.equal(childOf(result).status, "stopped");
	assert.match(result.content[0].text, /hc kill failed: no such terminal/);
	assert.deepEqual(h.calls().slice(-1), [["hc", "rm", "t-review"]]);
});

const removal = {
	app: { command: "hc rm", missing: { code: 3, stderr: '{"error":{"kind":"not_found","message":"no terminal t-review"}}' }, other: { code: 1, stderr: "the terminal is still running\n" } },
	tui: { command: "herdr tab close", missing: { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' }, other: { code: 1, stderr: "server busy\n" } },
} as const;

for (const host of ["app", "tui"] as const) {
	test(`${host}: stop is silent about a record the host has already removed`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].missing);
		const result = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(result).status, "stopped");
		assert.doesNotMatch(result.content[0].text, /Cleanup problems/);
	});

	test(`${host}: stop reports a removal that failed for another reason`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].other);
		const result = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(result).status, "stopped");
		assert.match(result.content[0].text, new RegExp(`Cleanup problems:\\n- ${removal[host].command} failed: `));
	});
}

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

for (const [host, stop] of [["app", appStop], ["tui", tuiStop]] as const) {
	test(`${host}: ending the session cleans up every child except the outlive one`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await h.call({ ...startParams, name: "second" });
		await h.call({ ...startParams, name: "keeper", outlive: true });
		const before = h.calls().length;

		await h.shutdown();

		const calls = h.calls().slice(before);
		assert.equal(calls.length, 4, "two commands for each of the two children, none for the outlive one");
		for (const name of ["review", "second"]) {
			assert.deepEqual(calls.filter((call) => call.includes(name) || call.some((arg) => arg.endsWith(`-${name}`))), stop(name));
		}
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

test("ending the session survives a cleanup command that fails", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc kill", { code: 1, stderr: "gone" });
	await h.shutdown();
	assert.deepEqual(h.calls().slice(-2), appStop("review"));
});

test("the watcher's state file lists the non-outlive children and follows the child set", async (t) => {
	const h = harness(t, "app");
	assert.equal(h.watched(), undefined, "nothing watched before the first child");
	await h.call({ ...startParams, name: "keeper", outlive: true });
	assert.deepEqual(h.stateFiles(), [], "an outlive child is never watched");

	await h.call(startParams);
	assert.deepEqual(h.watched(), [{ host: "app", name: "review", address: "t-review", session: "session-1" }]);
	const [file] = h.stateFiles();

	await h.call({ ...startParams, name: "second" });
	assert.deepEqual(h.stateFiles(), [file], "one state file, and so one watcher, per process");
	assert.deepEqual(h.watched()?.map((child) => child.name), ["review", "second"]);

	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.watched()?.map((child) => child.name), ["second"]);
	await h.call({ action: "stop", name: "second" });
	assert.deepEqual(h.stateFiles(), [], "the state file goes when the last watched child does");
});

test("the TUI state file carries the tab and pane to close", async (t) => {
	const h = harness(t, "tui");
	await h.call(startParams);
	assert.deepEqual(h.watched(), [{ host: "tui", name: "review", tabId: "w1:t-review", paneId: "w1:p-review", session: "session-1" }]);
});

test("a child is on the watcher's list before the TUI agent is ready", async (t) => {
	const h = harness(t, "tui");
	const gate = h.hosts.gate("start");
	h.hosts.respond("herdr agent start", { gate });
	const starting = h.call(startParams);
	await until(() => h.watched() !== undefined);
	assert.deepEqual(h.watched()?.map((child) => child.name), ["review"]);
	assert.ok(!h.calls().some((call) => call[2] === "prompt"), "the task has not been sent yet");
	h.hosts.open(gate);
	await starting;
});

test("reading a pending result leaves the child watched", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await h.call({ action: "result", name: "review" });
	assert.deepEqual(h.watched()?.map((entry) => entry.name), ["review"]);
});
