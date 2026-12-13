import assert from "node:assert/strict";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { envelope } from "../acceptance.ts";
import { childOf, HC_BLOCKED, HC_DONE, HC_TIMEOUT, harness, hcExited, intro, labelOf, startParams, untilSettled, untilWaits } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

test("a report waits while the parent is in a run, and goes out in one message with the others when it settles", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b") };
	for (const [name, gate] of Object.entries(gates)) h.hosts.respond(`hc wait|${name}`, { gate, stdout: HC_DONE });
	await h.startRun();
	for (const name of ["a", "b"]) {
		const child = childOf(await h.call({ ...startParams, name }));
		writeSession(child.sessionDir, [user("x"), assistant(`reply of ${name}`, "stop")]);
	}
	h.hosts.open(gates.a);
	await untilSettled(h, "a");
	await sleep(600);
	h.hosts.open(gates.b);
	await untilSettled(h, "b");
	await sleep(600);
	assert.equal(h.sent.length, 0, "a busy parent is sent nothing, however long the window has been over");

	await h.endRun();

	assert.equal(h.sent.length, 1);
	const [{ message, options }] = h.sent;
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
	assert.ok(message.content.startsWith(intro));
	assert.deepEqual(message.details.results.map((result) => result.child.name).sort(), ["a", "b"]);
});

test("an idle parent is sent the report when the window ends", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await h.startRun();
	await h.endRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
});

test("a steer drops the report held for its child, and only the new round's result goes out", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop")]);
	h.hosts.open(first);
	await untilSettled(h);
	await sleep(400);

	await h.call({ action: "steer", name: "review", message: "more" });
	await h.endRun();
	assert.equal(h.sent.length, 0, "the old round's report is gone, and Pi was never given it to queue");

	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	h.hosts.open(second);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /second reply/);
	assert.doesNotMatch(h.sent[0].message.content, /first reply/);
});

test("a stop that fails keeps the report waiting for the window, and it is sent once", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await untilSettled(h);
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });

	const failed = await h.call({ action: "stop", name: "review" });

	assert.equal(failed.isError, true);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nthe reply/);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 1, "once");
});

test("a stop that fails keeps the report for a busy parent too, and it goes when the parent settles", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await untilSettled(h);
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	assert.equal((await h.call({ action: "stop", name: "review" })).isError, true);
	await sleep(400);
	assert.equal(h.sent.length, 0);

	await h.endRun();

	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].message.content, /the reply/);
});

test("a stop that succeeds drops the report held for a busy parent", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await untilSettled(h);
	await h.call({ action: "stop", name: "review" });

	await h.endRun();

	assert.equal(h.sent.length, 0);
});

test("a notice held for a busy parent is dropped if the child works again before the parent settles", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const working = h.hosts.gate("working");
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate: working, stdout: HC_TIMEOUT }]);
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length === 2);
	await sleep(400);
	assert.equal(h.sent.length, 0, "blocked, and the parent is busy, so the notice is held");

	h.hosts.open(working);
	await until(() => h.waits().length >= 3);
	await h.endRun();

	assert.equal(h.sent.length, 0, "it was only blocked for a moment");
});

test("a report of an earlier round that lands after a steer says which round it is, and does not stand for the next round's", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop")]);
	// Round 0's report is on its way: Pi has it queued, and nothing can take it back.
	await until(() => h.sent.length === 1);

	const steered = await h.call({ action: "steer", name: "review", message: "more" });
	assert.equal(
		steered.content[0].text,
		`Sent to "review" (id ${basename(child.sessionDir)}, round 1). Harness: Herdr App. Model: provider/model. Its next result will arrive as a subagent-result message; do not poll. A report of an earlier round may still arrive, and is superseded by this round's.`,
	);
	h.land(0);

	assert.ok(h.sent[0].message.content.includes(`complete: ${labelOf(child)}\n`), "the old report says it is round 0's");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.round, listed.delivered], [1, false], "it did not count as the answer to the steer");

	h.hold = false;
	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	assert.ok(h.sent[1].message.content.includes(`complete: ${labelOf({ ...child, round: 1 })}\n`));
	assert.match(h.sent[1].message.content, /second reply/);
});

test("a stop of a child that was retired already takes back the report that waits for a busy parent, for good", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	// The program ends: the child is retired and removed, and its report waits for the parent.
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");

	assert.match((await h.call({ action: "stop", name: "review" })).content[0].text, /already stopped/);
	await h.endRun();

	assert.equal(h.sent.length, 0, "the parent asked for the end, so it does not get the report");
	// And it stays so after a resume.
	await h.shutdown("resume");
	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();
	assert.equal(next.sent.length, 0);
	assert.equal(childOf(await next.call({ action: "result", name: "review" })).sessionDir, child.sessionDir);
});
