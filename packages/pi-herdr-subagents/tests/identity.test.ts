import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { childOf, HC_DONE, harness, hcExited, newSession, startParams } from "./harness.ts";
import { assistant, until, user, writeSession } from "./support.ts";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

for (const host of ["app", "tui"] as const) {
	test(`${host}: the host is told a name no other child can have, and the name the model gave stays the label`, async (t) => {
		const h = harness(t, host);
		const one = childOf(await h.call(startParams));
		const other = h.load({ session: newSession("session-2") });
		const two = childOf(await other.call(startParams));

		assert.match(one.hostName, /^review-[0-9a-f]{6}$/);
		assert.match(two.hostName, /^review-[0-9a-f]{6}$/);
		assert.notEqual(one.hostName, two.hostName, "two parents starting `review` do not share a host name");
		assert.equal(one.name, "review");
		const first = h.calls().find((call) => call[1] === (host === "app" ? "run" : "tab"));
		assert.ok(first);
		if (host === "app") assert.equal(first[first.indexOf("--name") + 1], one.hostName);
		else assert.equal(first[first.indexOf("--label") + 1], "review", "the tab still shows the model's name");
	});
}

test("a 32-character name still leaves a host name hc accepts: at most 32 of a-z, 0-9, - and _", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, name: "a".repeat(20) + "_" + "b".repeat(11) }));
	assert.ok(child.hostName.length <= 32, child.hostName);
	assert.match(child.hostName, /^[a-z0-9_-]{1,32}$/);
	assert.ok(child.hostName.startsWith("aaaaaaaaaaaaaaaaaaaa_bbbb"), "the name is still recognisable");
});

test("App: every command after the start targets the terminal's address, never the name", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length >= 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.call({ action: "stop", name: "review" });
	const targets = h.hosts.calls().filter((call) => call[1] !== "run").map((call) => call[2]);
	assert.ok(targets.length >= 4);
	for (const target of targets) assert.equal(target, "t-review", "wait, send, kill, rm: all by address");
	assert.ok(!h.hosts.calls().some((call) => call.includes(child.hostName) && call[1] !== "run"));
});

test("TUI: the agent commands name the host name, so a same-named child of another parent is never reached", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length >= 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.call({ action: "stop", name: "review" });
	// `agent start` also carries the name Pi shows for its session, so look at the commands that find an agent.
	const agentCommands = h.hosts.calls().filter((call) => call[1] === "agent" && call[2] !== "start");
	assert.ok(agentCommands.length >= 4);
	for (const call of agentCommands) assert.equal(call[3], child.hostName, call.join(" "));
});

test("a name used again gives a new record, the old one stays, and a report queued for the old one is not overwritten", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	await h.start();
	const first = childOf(await h.call(startParams));
	writeSession(first.sessionDir, [user("x"), assistant("report of the first", "stop")]);
	// The first child's program exits, so its report is queued. Then the name is used again, within the window.
	h.hosts.respond("hc wait|review", [{ stdout: hcExited(0) }, { stdout: HC_DONE }]);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	const second = childOf(await h.call(startParams));
	writeSession(second.sessionDir, [user("x"), assistant("report of the second", "stop")]);

	await until(() => h.sent.length >= 1);
	await sleep(1800);

	const reports = h.sent.map((sent) => sent.message.content).join("\n");
	assert.match(reports, /report of the first/);
	assert.match(reports, /report of the second/);
	const listed = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.deepEqual(listed.map((child) => child.sessionDir), [first.sessionDir, second.sessionDir], "both records are listed");
});

test("stop that arrives while the tab is still being made waits for the start, and then ends the child it made", async (t) => {
	const h = harness(t, "tui");
	const gate = h.hosts.gate("tab");
	h.hosts.respond("herdr tab create", { gate, stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review" }, root_pane: { pane_id: "w1:p-review" } } }) });
	const starting = h.call(startParams);
	await until(() => h.calls().some((call) => call[2] === "create"));
	const stopping = h.call({ action: "stop", name: "review" });
	await sleep(100);
	assert.deepEqual(h.calls().map((call) => call[2]), ["create"], "the stop has not touched anything yet");

	h.hosts.open(gate);
	const [started, stopped] = await Promise.all([starting, stopping]);

	assert.equal(childOf(started).status, "pending");
	assert.equal(childOf(stopped).status, "stopped");
	const child = childOf(started);
	assert.deepEqual(h.calls().map((call) => call.slice(1, 3).join(" ")), ["tab create", "agent start", "agent prompt", "agent send-keys", "tab close"], "the tab it made is closed, none is left");
	assert.ok(h.calls().at(-2)?.includes(child.hostName));
	assert.deepEqual(h.stateFiles(), []);
	await sleep(300);
	assert.equal(h.waits().length <= 1, true, "and nothing watches it afterwards");
});

test("stop that arrives while a steer is being sent leaves the child stopped, not pending and watched again", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("send");
	h.hosts.respond("hc send", { gate });
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length >= 1);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));
	const stopping = h.call({ action: "stop", name: "review" });
	await sleep(100);
	assert.ok(!h.calls().some((call) => call[1] === "kill"), "the stop waits for the steer");

	h.hosts.open(gate);
	await Promise.all([steering, stopping]);

	assert.deepEqual(h.calls().slice(-2).map((call) => call[1]), ["kill", "rm"]);
	const [listed] = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.equal(listed.status, "stopped");
	const waits = h.waits().length;
	await sleep(500);
	assert.equal(h.waits().length, waits, "no monitor was started for it after the stop");
	assert.equal(childOf(await h.call({ action: "result", name: "review" })).sessionDir, child.sessionDir);
});

test("a steer asked for after a stop is refused, however close behind", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	const stopping = h.call({ action: "stop", name: "review" });
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await stopping;
	await assert.rejects(steering, /"review" is stopped/);
});

test("two children start at once without waiting for each other", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("slow");
	h.hosts.respond("hc run|slow", { gate, stdout: '{"address":"t-slow"}' });
	const slow = h.call({ ...startParams, name: "slow" });
	await until(() => h.calls().length === 1);
	assert.equal(childOf(await h.call({ ...startParams, name: "fast" })).status, "pending");
	h.hosts.open(gate);
	await slow;
});

test("shutdown aborts a probe that is still running, so nothing is left asking the host", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	const hold = h.hosts.gate("probe");
	h.hosts.respond("hc get", { gate: hold });
	const next = h.load();
	const starting = next.start("reload");
	await until(() => h.probes().length === 1);
	const pid = h.hosts.pids()[h.hosts.calls().findIndex((call) => call[1] === "get")];
	assert.ok(alive(pid));

	await next.shutdown("reload");

	// The probe's own timeout would end it after 10 seconds, so it must be shut down well before that.
	await until(() => !alive(pid), 5_000);
	await starting;
});

test("shutdown aborts a monitor's probe too", async (t) => {
	const h = harness(t, "app");
	const hold = h.hosts.gate("probe");
	h.hosts.respond("hc wait|review", { code: 1, stderr: "the core is restarting\n" });
	h.hosts.respond("hc get", { gate: hold });
	await h.call(startParams);
	await until(() => h.probes().length === 1);
	const pid = h.hosts.pids()[h.hosts.calls().findIndex((call) => call[1] === "get")];

	await h.shutdown("reload");

	// The probe's own timeout would end it after 10 seconds, so it must be shut down well before that.
	await until(() => !alive(pid), 5_000);
	void hold;
});

test("shutdown clears the batch timer, so a report waiting in the window is not sent by a runtime that is gone", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 300 } });
	const clear = t.mock.method(globalThis, "clearTimeout");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("queued", "stop")]);
	await until(async () => (await h.call({ action: "list" })).details.children?.[0].status === "complete" && h.sent.length === 0);
	const before = clear.mock.callCount();

	await h.shutdown("reload");

	assert.ok(clear.mock.callCount() > before, "the timer was cleared");
	await sleep(600);
	assert.equal(h.sent.length, 0);
});
