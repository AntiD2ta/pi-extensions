import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { childOf, HC_DONE, harness, hcExited, newSession, startParams, untilSettled, untilUnguarded } from "./harness.ts";
import { alive, assistant, bounded, toolUse, until, user, writeSession } from "./support.ts";

for (const host of ["app", "tui"] as const) {
	test(`${host}: the host is told a name no other child can have, and the name the model gave stays the label`, async (t) => {
		const h = harness(t, host);
		const one = childOf(await h.call(startParams));
		const other = h.load({ session: newSession("session-2") });
		const two = childOf(await other.call(startParams));

		assert.match(one.hostName, /^review-[0-9a-f]{16}$/);
		assert.match(two.hostName, /^review-[0-9a-f]{16}$/);
		assert.notEqual(one.hostName, two.hostName, "two parents starting `review` do not share a host name");
		assert.equal(one.name, "review");
		const first = h.calls().find((call) => call[1] === (host === "app" ? "run" : "tab"));
		assert.ok(first);
		if (host === "app") assert.equal(first[first.indexOf("--name") + 1], one.hostName);
		else assert.equal(first[first.indexOf("--label") + 1], one.hostName, "the tab is labelled with the host name, which no other child has, so a guardian can find it by it");
	});
}

test("a 32-character name still leaves a host name hc accepts: at most 32 of a-z, 0-9, - and _, with a suffix long enough that no other child shares it", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, name: "a".repeat(20) + "_" + "b".repeat(11) }));
	assert.ok(child.hostName.length <= 32, child.hostName);
	assert.match(child.hostName, /^[a-z0-9_-]{1,32}$/);
	assert.match(child.hostName, /^aaaaaaaaaaaaaaa-[0-9a-f]{16}$/, "the start of the name is still recognisable, and the suffix is 64 bits of chance");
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

	// Both reports reach the parent, in one message or two, whichever the window made of them.
	const reports = () => h.sent.map((sent) => sent.message.content).join("\n");
	await until(() => reports().includes("report of the first") && reports().includes("report of the second"));

	assert.match(reports(), /report of the first/);
	assert.match(reports(), /report of the second/);
	const listed = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.deepEqual(listed.map((child) => child.sessionDir), [second.sessionDir, first.sessionDir], "both records are listed, the running one first");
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
	const [started, stopped] = await bounded(Promise.all([starting, stopping]));

	assert.equal(childOf(started).status, "pending");
	assert.equal(childOf(stopped).status, "stopped");
	const child = childOf(started);
	assert.deepEqual(h.calls().map((call) => call.slice(1, 3).join(" ")), ["tab create", "tab rename", "agent start", "agent prompt", "agent send-keys", "tab close"], "the tab it made is closed, none is left");
	assert.ok(h.calls().at(-2)?.includes(child.hostName));
	await untilUnguarded(h, child.hostName);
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
	await bounded(Promise.all([steering, stopping]));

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
	const refused = assert.rejects(h.call({ action: "steer", name: "review", message: "more" }), /"review" is stopped/);
	await bounded(stopping);
	await bounded(refused);
});

test("two children start at once without waiting for each other", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("slow");
	h.hosts.respond("hc run|slow", { gate, stdout: '{"address":"t-slow"}' });
	const slow = h.call({ ...startParams, name: "slow" });
	await until(() => h.calls().length === 1);
	// A start that waited for the slow one would never end here, and the slow one is held until this ends.
	try {
		assert.equal(childOf(await bounded(h.call({ ...startParams, name: "fast" }))).status, "pending");
	} finally {
		h.hosts.open(gate);
	}
	await bounded(slow);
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

	await bounded(next.shutdown("reload"));

	// The probe's own timeout would end it after 10 seconds, so it must be shut down well before that. This bound is shorter than the
	// suite's on purpose: it is what tells a probe that the shutdown aborted from one that only timed out.
	await until(() => !alive(pid), 5_000);
	await bounded(starting);
});

test("shutdown aborts a monitor's probe too", async (t) => {
	const h = harness(t, "app");
	const hold = h.hosts.gate("probe");
	h.hosts.respond("hc wait|review", { code: 1, stderr: "the core is restarting\n" });
	h.hosts.respond("hc get", { gate: hold });
	await h.call(startParams);
	await until(() => h.probes().length === 1);
	const pid = h.hosts.pids()[h.hosts.calls().findIndex((call) => call[1] === "get")];

	await bounded(h.shutdown("reload"));

	// The probe's own timeout would end it after 10 seconds, so it must be shut down well before that. This bound is shorter than the
	// suite's on purpose: it is what tells a probe that the shutdown aborted from one that only timed out.
	await until(() => !alive(pid), 5_000);
	void hold;
});

test("a report waiting for the parent is not sent by a runtime that has shut down, whenever the parent settles", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("queued", "stop")]);
	await untilSettled(h);

	await h.shutdown("reload");

	await h.endRun();
	assert.equal(h.sent.length, 0, "not when the parent settles");
});

test("a shutdown that cuts the adoption short schedules nothing: the result that was waiting is not sent afterwards", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	await h.start();
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length === 1);
	await h.shutdown("reload");
	writeSession(child.sessionDir, [user("x"), assistant("finished in the gap", "stop")]);
	h.hosts.respond("hc get", { gate: h.hosts.gate("probe") });
	const next = h.load();
	// What the adoption queues, if it queues anything, goes out when the parent's run settles.
	await next.startRun();
	const starting = next.start("reload");
	await until(() => h.probes().length === 1);

	await bounded(next.shutdown("reload"));
	await bounded(starting);

	await next.endRun();
	assert.equal(next.sent.length, 0);
	assert.equal(h.waits().length, 1, "and no monitor was started for the child");
});

test("a shutdown that comes while the adoption waits for a retirement finds the live child taken already: a guardian serves it, and the next runtime keeps that one", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const gone = childOf(await h.call(startParams));
	const live = childOf(await h.call({ ...startParams, name: "second" }));
	await until(() => h.guardians(gone.hostName).length === 1 && h.guardians(live.hostName).length === 1);
	await h.shutdown("reload");
	// The guardians of an earlier Pi are gone, so adopting the live child starts a new one.
	for (const pid of [...h.guardians(gone.hostName), ...h.guardians(live.hostName)]) process.kill(pid, "SIGKILL");
	await until(() => h.guardians(live.hostName).length === 0);
	// One child is gone, and the host holds up the removal of its record.
	const removal = h.hosts.gate("rm");
	h.hosts.respond("hc get|review", { code: 3, stderr: "not found" });
	h.hosts.respond("hc rm|review", { gate: removal });

	const next = h.load();
	const starting = next.start("reload");
	let shutting: Promise<void> | undefined;
	// A failed assertion must not leave the removal held, because the test's cleanup waits for it.
	try {
		await until(() => h.calls().some((call) => call[1] === "rm" && call[2] === "t-review"));
		assert.equal(h.guardians(live.hostName).length, 1, "the live child was taken before the retirement began");
		shutting = next.shutdown("reload");
	} finally {
		h.hosts.open(removal);
	}
	await bounded(starting);
	await bounded(shutting);
	const [guardian] = h.guardians(live.hostName);

	const after = h.load();
	await bounded(after.start("reload"));
	assert.deepEqual(h.guardians(live.hostName), [guardian], "no second guardian was started beside it");
});

test("a steer that is still being sent cannot revive a child the monitor has found gone", async (t) => {
	const h = harness(t, "app");
	const exit = h.hosts.gate("exit");
	const send = h.hosts.gate("send");
	// A terminal that has exited says so every time it is asked.
	h.hosts.respond("hc wait|review", [{ gate: exit, stdout: hcExited(137) }, { stdout: hcExited(137) }]);
	h.hosts.respond("hc send", { gate: send });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length === 1);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));

	const queued = h.queued();
	h.hosts.open(exit);
	// The monitor's wait ended, and what it saw is in the child's queue, behind the steer.
	await until(() => h.queued() > queued);
	// A failed assertion must not leave the steer held, because the test's cleanup waits for it.
	try {
		assert.ok(!h.calls().some((call) => call[1] === "rm"), "the removal waits for the steer, which holds the child");
	} finally {
		h.hosts.open(send);
	}
	await bounded(steering);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	assert.ok(h.calls().some((call) => call[1] === "rm"), "then the child is removed");
	await untilUnguarded(h, child.hostName);
});

test("an exit the monitor saw before a steer is not reported as the answer to the steer", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	const exit = h.hosts.gate("exit");
	const send = h.hosts.gate("send");
	// The program exits, and a terminal that has exited says so every time it is asked.
	h.hosts.respond("hc wait|review", [{ gate: exit, stdout: hcExited(0) }, { stdout: hcExited(0) }]);
	h.hosts.respond("hc send", { gate: send });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the first reply", "stop")]);
	await until(() => h.waits().length === 1);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));
	const queued = h.queued();
	h.hosts.open(exit);
	// The monitor has seen the exit, and what it saw is queued behind the steer.
	await until(() => h.queued() > queued);
	h.hosts.open(send);
	await bounded(steering);
	await until(() => h.sent.length >= 1);

	const reports = h.sent.map((sent) => sent.message.content).join("\n");
	assert.doesNotMatch(reports, /the first reply/, "the old round's reply is not what the steer got");
	assert.match(reports, /failed: review \(id [\w-]+, round \d+\): the child exited with code 0/, "the exit is judged again, against the round the child is in now");
});

test("a retirement queued behind a steer when the runtime shuts down is dropped: nothing touches the host or the session afterwards", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const exit = h.hosts.gate("exit");
	const send = h.hosts.gate("send");
	h.hosts.respond("hc wait|review", [{ gate: exit, stdout: hcExited(0) }, { sleepMs: 600_000 }]);
	h.hosts.respond("hc send", { gate: send });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length === 1);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));
	const queued = h.queued();
	h.hosts.open(exit);
	await until(() => h.queued() > queued);

	const shutting = h.shutdown("reload");
	h.hosts.open(send);
	await bounded(steering);
	await bounded(shutting);
	const entries = h.session.entries.length;
	const calls = h.calls().length;
	await sleep(500);

	assert.ok(!h.calls().some((call) => call[1] === "rm"), "the host's record was not removed by a runtime that is gone");
	assert.equal(h.calls().length, calls);
	assert.equal(h.session.entries.length, entries, "and the session was not written to");
	// The steer finished before the shutdown went on, so the next runtime finds it recorded, and the child still there.
	const next = h.load();
	await next.start("reload");
	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.status, listed.round], ["pending", 1]);
});

test("a stop queued behind a steer is not undone by the retirement queued behind the stop", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	const exit = h.hosts.gate("exit");
	const send = h.hosts.gate("send");
	h.hosts.respond("hc wait|review", [{ gate: exit, stdout: hcExited(0) }, { sleepMs: 600_000 }]);
	h.hosts.respond("hc send", { gate: send });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length === 1);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));
	const stopping = h.call({ action: "stop", name: "review" });

	// The monitor finds the exit while the stop waits for the steer, so the retirement queues behind the stop.
	const queued = h.queued();
	h.hosts.open(exit);
	await until(() => h.queued() > queued);
	h.hosts.open(send);
	await bounded(Promise.all([steering, stopping]));
	// A read takes its turn in the child's queue, after the retirement that was queued before it.
	await h.call({ action: "result", name: "review" });

	const [listed] = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.equal(listed.status, "stopped", "the retirement found the child stopped and left it so");
	assert.equal(h.sent.length, 0, "and it reports nothing for a child the parent stopped");
});

test("a result read while a steer is being sent waits for the steer, and then reads the new round", async (t) => {
	const h = harness(t, "app");
	const send = h.hosts.gate("send");
	h.hosts.respond("hc send", { gate: send });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop")]);
	const steering = h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.calls().some((call) => call[1] === "send"));

	let read = false;
	const reading = h.call({ action: "result", name: "review" }).then((result) => {
		read = true;
		return result;
	});
	await sleep(300);
	// A failed assertion must not leave the steer held, because the test's cleanup waits for it.
	try {
		assert.equal(read, false, "the read waits its turn");
	} finally {
		h.hosts.open(send);
	}
	await bounded(steering);
	const result = await bounded(reading);
	assert.match(result.content[0].text, /^pending: review \(id [\w-]+, round \d+\)/, "the old reply is not the answer to the new steer");
	assert.equal(childOf(result).round, 1);
});
