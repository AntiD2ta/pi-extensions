import assert from "node:assert/strict";
import { appendFileSync, utimesSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { envelope } from "../acceptance.ts";
import { CHILD_ENTRY } from "../children.ts";
import { childOf, fenced, HC_DONE, harness, hcExited, intro, labelOf, startParams, untilSettled, untilWaits } from "./harness.ts";
import { assistant, jsonl, spent, toolResult, toolUse, until, usage, user, writeSession, written } from "./support.ts";

/** What `herdr agent wait` answers: the status is at result.agent.agent_status. */
const tuiAnswer = (status: string) => JSON.stringify({ result: { agent: { name: "review", agent_status: status } } });

/** What a child that waits for its own children writes: an interim reply, then work when they report, and a final reply. */
const interim = written(assistant("WAITING: the reviewers are running", "stop"), 1);
/** A first reply that wakes the parent, for the tests of what Pi's queue does with it: an interim one is appended at once, and never waits there. */
const early = written(assistant("FINAL: first findings", "stop"), 1);
const final = written(assistant("FINAL: no findings", "stop"), 2);
const worked = [toolUse(), toolResult()];

test("App: a final reply the child writes later, with no steer, reaches the parent once, as an update of the same round", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "WAITING: the reviewers are running")}`);

	// The child's own children report, and it works again. Nobody steered it.
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);

	assert.match(h.sent[1].message.content, /\ncomplete: review \(id [\w-]+, round 0, update 1\)\n/);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.deepEqual(h.sent[1].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.deepEqual([h.sent[1].message.details.results[0].child.round, h.sent[1].message.details.results[0].child.updates], [0, 1]);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 2, "the monitor's later looks at the same reply send nothing");
});

test("each further final reply is the next update of the round, delivered once", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	const gates = [h.hosts.gate("first"), h.hosts.gate("second"), h.hosts.gate("third")];
	h.hosts.respond("hc wait|review", gates.map((gate) => ({ gate, stdout: HC_DONE })));
	const child = childOf(await h.call(startParams));
	const again = written(assistant("FINAL: and one more thing", "stop"), 3);
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(gates[0]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(gates[1]);
	await until(() => h.sent.length === 2);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final, ...worked, again]);
	h.hosts.open(gates[2]);
	await until(() => h.sent.length === 3);

	assert.equal(h.sent[2].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 2 })}\n${fenced("review", "FINAL: and one more thing")}`);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 3);
});

test("TUI: a final reply written while the agent is waited on for work is delivered as an update when it stops", async (t) => {
	const h = harness(t, "tui");
	const working = h.hosts.gate("working");
	const stopped = h.hosts.gate("stopped");
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiAnswer("idle") }, { gate: stopped, stdout: tuiAnswer("idle") }]);
	h.hosts.respond("herdr agent wait|working", { gate: working, stdout: tuiAnswer("working") });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);

	// The agent works again: the wait for work ends, and the next wait is for its stop.
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(working);
	await until(() => h.waits().length === 3);
	assert.equal(h.sent.length, 1, "it is still working");
	h.hosts.open(stopped);
	await until(() => h.sent.length === 2);

	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 2);
});

test("an update that never landed is sent again once after a reload, with the first reply left alone", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	// Pi queues what is sent, and only some of it reaches the transcript.
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	h.land(0);
	const withUsage = written(assistant("FINAL: no findings", "stop", spent("anthropic", "claude-a", usage(100, 10, 0.25))), 2);
	const file = writeSession(child.sessionDir, [user("task"), interim, ...worked, withUsage]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	// The child's session grows once the update was made, with a cost that is not the update's.
	appendFileSync(file, jsonl([{ type: "usage", id: "u", kind: "cache_warm", provider: "anthropic", model: "claude-a", usage: usage(1000, 0, 0.5) }]));
	// Escape clears Pi's queue: the update never becomes part of the transcript.
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, h.sent[1].message.content);
	assert.match(next.sent[0].message.content, /round 0, update 1\)/);
	const [made] = h.sent[1].message.details.results;
	assert.equal(made.metrics?.cost, 0.25, "the update was made with this");
	assert.deepEqual(next.sent[0].message.details.results[0].metrics, made.metrics, "and it is sent again with the same numbers, not the session's now");

	// This time it lands, so a later reload leaves both alone.
	await next.shutdown("reload");
	const third = h.load();
	await third.startRun();
	await third.start("reload");
	await third.endRun();
	assert.equal(third.sent.length, 0);
});

test("an update that never landed gives way to a later reply written while no monitor ran: only the latest is sent after a reload", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	h.land(0);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	await h.shutdown("reload");
	const again = written(assistant("FINAL: and one more thing", "stop"), 3);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final, ...worked, again]);

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await next.endRun();

	assert.equal(next.sent.length, 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 2 })}\n${fenced("review", "FINAL: and one more thing")}`);
});

test("an earlier reply that lands after the update was sent does not stand for the update", async (t) => {
	const h = harness(t, "app");
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), early]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	// Pi still holds the first reply when the child's later reply is sent.
	writeSession(child.sessionDir, [user("task"), early, ...worked, final]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	const delivered = async () => (await h.call({ action: "list" })).details.children?.[0].delivered;

	h.land(0);
	assert.equal(await delivered(), false, "the parent has the first reply, and not the update");
	h.land(1);
	assert.equal(await delivered(), true);
});

test("a steer starts a new round: its first reply is that round's result again, and the replies after it are its updates", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.details.results[0].child.updates, 1);

	await h.call({ action: "steer", name: "review", message: "more" });
	const [fresh] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([fresh.round, fresh.updates, fresh.repliedAt, fresh.delivered], [1, undefined, undefined, false], "the new round has no reply, and no update, yet");
	const steered = [user("task"), interim, ...worked, final, user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`)];
	const steering = "\n\nMessages sent to the child after its task (1):\n- parent: more";
	writeSession(child.sessionDir, [...steered, written(assistant("round one", "stop"), 3)]);
	await until(() => h.sent.length === 3);
	assert.equal(h.sent[2].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, round: 1 })}\n${fenced("review", "round one")}${steering}`);

	writeSession(child.sessionDir, [...steered, written(assistant("round one", "stop"), 3), ...worked, written(assistant("round one, again", "stop"), 4)]);
	await until(() => h.sent.length === 4);
	assert.equal(h.sent[3].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, round: 1, updates: 1 })}\n${fenced("review", "round one, again")}${steering}`);
});

test("an update of an earlier round that lands after a steer says its round, and does not stand for the next round's", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	h.land(0);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => h.sent.length === 2);

	// The update is on its way: Pi has it queued, and nothing can take it back.
	await h.call({ action: "steer", name: "review", message: "more" });
	h.land(1);

	assert.ok(h.sent[1].message.content.includes(`complete: ${labelOf({ ...child, updates: 1 })}\n`), "it says it is round 0's");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.round, listed.delivered], [1, false], "it did not count as the answer to the steer");

	h.hold = false;
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final, user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), written(assistant("round one", "stop"), 3)]);
	await until(() => h.sent.length === 3);
	assert.ok(h.sent[2].message.content.includes(`complete: ${labelOf({ ...child, round: 1 })}\n`));
});

test("a final reply written while no monitor ran is delivered once after a reload, as an update", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await next.endRun();
	assert.equal(next.sent.length, 1, "once");
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.equal(h.sent.length, 1, "the old runtime sent nothing more");

	// The update landed, so another reload leaves it alone, and the monitor that looks again sends nothing.
	await next.shutdown("reload");
	const third = h.load();
	await third.startRun();
	await third.start("reload");
	await untilWaits(h, 2);
	await third.endRun();
	assert.equal(third.sent.length, 0);
	const [listed] = (await third.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.round, listed.updates, listed.delivered], [0, 1, true]);
});

test("result gives the latest reply, and a read of one the monitor has not seen yet is the parent's copy of that update: none is sent beside it, also after a resume", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);

	// The child works again, and the parent reads before the monitor has looked.
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	const read = await h.call({ action: "result", name: "review" });
	assert.equal(read.content[0].text, `complete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.equal(read.details.final, true);
	assert.notEqual(read.isError, true);
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.updates, listed.delivered], [1, true], "the read has landed");

	// The host says the child stopped, and the monitor finds the reply the parent read.
	h.hosts.open(second);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 1);
	await h.shutdown("resume");

	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();
	assert.equal(next.sent.length, 0, "the read is in the transcript");
});

test("a read of a later reply while the first reply's report is still on its way keeps the later one, for a crash that loses the read", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	h.hold = true;
	h.holdResults = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), early]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("task"), early, ...worked, final]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round 0, update 1\)\n/);
	// Pi dies before it writes either to the transcript.
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
});

test("a child that writes a later reply and then exits has the reply delivered as an update, and is stopped and removed", async (t) => {
	const h = harness(t, "app");
	const first = h.hosts.gate("first");
	const ends = h.hosts.gate("ends");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: ends, stdout: hcExited(0) }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);

	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(ends);
	await until(() => h.sent.length === 2);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");

	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.ok(h.calls().some((call) => call[1] === "rm"), "its record is removed");
	assert.equal(h.sent.length, 2, "and nothing more is sent");
});

test("a child that exits after its update was delivered is stopped and removed, with no second report of it", async (t) => {
	const h = harness(t, "app");
	const gates = [h.hosts.gate("first"), h.hosts.gate("second"), h.hosts.gate("ends")];
	h.hosts.respond("hc wait|review", [{ gate: gates[0], stdout: HC_DONE }, { gate: gates[1], stdout: HC_DONE }, { gate: gates[2], stdout: hcExited(0) }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(gates[0]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	h.hosts.open(gates[1]);
	await until(() => h.sent.length === 2);

	// The parent is in a run, so whatever the exit queues waits for its end, however long the window is.
	await h.startRun();
	h.hosts.open(gates[2]);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	await h.endRun();

	assert.ok(h.calls().some((call) => call[1] === "rm"), "its record is removed");
	assert.equal(h.sent.length, 2, "the reply the parent has is not sent again");
});

test("a failure after a delivered reply is not an update, and a reply that follows it is", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);

	// A turn that Pi may retry, and then one that a person aborted: neither is a final reply.
	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant(undefined, "error", { errorMessage: "overloaded" }), 2)]);
	await untilWaits(h, 2);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant("half a reply", "aborted"), 3)]);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 1);
	assert.equal((await h.call({ action: "result", name: "review" })).details.verdict?.status, "failed", "result still says what the file holds");

	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant("half a reply", "aborted"), 3), user("go on"), written(assistant("FINAL: done after all", "stop"), 4)]);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /\ncomplete: review \(id [\w-]+, round 0, update 1\)\n<subagent-output name="review">\nFINAL: done after all\n<\/subagent-output>\n\nMessages sent to the child after its task \(1\):\n- human: go on$/);
});

test("a record from before updates takes the reply it carried from the report kept for it: that reply is not sent again, and a later one is", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	// The build before updates recorded no reply, and no update.
	for (const entry of h.session.entries) {
		if (entry.customType === CHILD_ENTRY) for (const field of ["repliedAt", "updates"]) delete (entry.data as { child: Record<string, unknown> }).child[field];
	}

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await untilWaits(h, 2);
	await next.endRun();
	assert.equal(next.sent.length, 0, "the reply the parent has is not sent again");

	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
});

test("a child reported failed on a provider error that it then recovers from has its reply delivered as an update", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	const next = h.hosts.gate("next-look");
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { gate: next, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	const failure = written(assistant(undefined, "error", { errorMessage: "overloaded" }), 1);
	writeSession(child.sessionDir, [user("task"), failure]);
	await until(() => h.sent.length === 1);
	h.hosts.open(next);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round 0\): child hit an error\n/);

	// Pi's retry went through after all.
	writeSession(child.sessionDir, [user("task"), failure, written(assistant("recovered", "stop"), 2)]);
	await until(() => h.sent.length === 3);

	assert.equal(h.sent[2].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "recovered")}`);
});

test("a stop takes back an update that is not sent yet, as it does a first reply", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	// The parent is in a run, so the update waits, however long the window is.
	await h.startRun();
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await untilSettled(h);

	await h.call({ action: "stop", name: "review" });
	await h.endRun();

	assert.equal(h.sent.length, 1, "the parent asked for the end, so it does not get the update");
});

test("after a steer and a reload the new round has no reply yet, whatever report was kept for the round before", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { sleepMs: 600_000 }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");

	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.round, listed.repliedAt, listed.updates, listed.delivered], [1, undefined, undefined, false]);
});

test("App: once the result is out, a later final reply is noticed from the session file within seconds, without asking the host", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	// The host says the child stopped, and then holds the monitor in its next wait: it may be 240 seconds before it answers. Only the file tells of the later reply.
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	const asked = h.hosts.calls().length;

	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => h.sent.length === 2);

	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.equal(h.hosts.calls().length, asked, "the host was not asked");
});

test("TUI: the file tells of a later reply while the host holds the agent in its wait for work", async (t) => {
	const h = harness(t, "tui", { timing: { fileMs: 40 } });
	const working = h.hosts.gate("working");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiAnswer("idle") });
	h.hosts.respond("herdr agent wait|working", { gate: working, stdout: tuiAnswer("working") });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	const asked = h.hosts.calls().length;

	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => h.sent.length === 2);

	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.equal(h.hosts.calls().length, asked, "the host was not asked");
});

test("before the round's result is out the file delivers nothing: the host says when the child stopped, and only then is it looked at", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const stopped = h.hosts.gate("stopped");
	// The host says the child stopped though it has written no final reply, and then holds the monitor in its next wait.
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { gate: stopped, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), toolUse()]);
	await until(() => h.waits().length === 2);

	writeSession(child.sessionDir, [user("task"), toolUse(), final]);
	await sleep(400);
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.status, "pending", "the file holds a final reply, and the host has not looked since");
	assert.equal(h.sent.length, 0);

	h.hosts.open(stopped);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "FINAL: no findings")}`);
});

test("a change to the file that is no final reply sends nothing, and the look goes on for one that is", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);

	// The child works, and then a turn of it is aborted: the file is judged each time, and neither is a final reply.
	for (const entries of [worked, [...worked, written(assistant("half a reply", "aborted"), 2)]]) {
		const judged = h.queued();
		writeSession(child.sessionDir, [user("task"), interim, ...entries]);
		await until(() => h.queued() > judged);
	}
	await sleep(200);
	assert.equal(h.sent.length, 1);

	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant("half a reply", "aborted"), 2), user("go on"), written(assistant("FINAL: done after all", "stop"), 3)]);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /\ncomplete: review \(id [\w-]+, round 0, update 1\)\n/);
});

test("a file that does not change is not judged again", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);

	// The first look judges once, whatever it finds. After it, only a write is a reason to judge.
	await sleep(200);
	const judged = h.queued();
	await sleep(300);
	assert.equal(h.queued(), judged);
});

test("the file's modification time and its size each tell of a write: one that leaves the time as it was, and one that leaves the size", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	await sleep(200);

	// A clock that steps in seconds, say, leaves the time as it was: the size says it.
	const kept = new Date(Date.now() - 60_000);
	utimesSync(file, kept, kept);
	await sleep(200);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant("FINAL: one", "stop"), 2)]);
	utimesSync(file, kept, kept);
	await until(() => h.sent.length === 2);

	// A write that leaves the size as it was: the time says it.
	writeSession(child.sessionDir, [user("task"), interim, ...worked, written(assistant("FINAL: two", "stop"), 3)]);
	await until(() => h.sent.length === 3);
	assert.match(h.sent[2].message.content, /\ncomplete: review \(id [\w-]+, round 0, update 2\)\n<subagent-output name="review">\nFINAL: two\n/);
});

test("stop ends the look at the file: a reply written after it is judged by no one", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);

	await h.call({ action: "stop", name: "review" });
	const judged = h.queued();
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await sleep(400);

	assert.equal(h.queued(), judged, "nothing looked at the file");
	assert.equal(h.sent.length, 1);
});

test("a child that exits ends the look at the file", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const first = h.hosts.gate("first");
	const ends = h.hosts.gate("ends");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: ends, stdout: hcExited(0) }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);

	h.hosts.open(ends);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	const judged = h.queued();
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await sleep(400);

	assert.equal(h.queued(), judged, "nothing looked at the file");
	assert.equal(h.sent.length, 1);
});

test("a steer ends the look at the file: the new round's first reply is the host's to tell, and the look begins again once it is out", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	const gates = [h.hosts.gate("first"), h.hosts.gate("parked"), h.hosts.gate("round-one"), h.hosts.gate("parked-again")];
	h.hosts.respond("hc wait|review", gates.map((gate) => ({ gate, stdout: HC_DONE })));
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(gates[0]);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);

	await h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.waits().length === 3);
	const judged = h.queued();
	const steered = [user("task"), interim, user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`)];
	const replied = written(assistant("round one", "stop"), 3);
	writeSession(child.sessionDir, [...steered, replied]);
	await sleep(400);
	assert.equal(h.queued(), judged, "nothing looked at the file: the new round has no result yet");
	assert.equal(h.sent.length, 1);

	h.hosts.open(gates[2]);
	await until(() => h.sent.length === 2);
	await until(() => h.waits().length === 4);
	writeSession(child.sessionDir, [...steered, replied, ...worked, written(assistant("round one, again", "stop"), 4)]);
	await until(() => h.sent.length === 3);
	assert.match(h.sent[2].message.content, /\ncomplete: review \(id [\w-]+, round 1, update 1\)\n/);
});

test("App: the look at the file keeps its own pace, 2.5 seconds, when the tests do not shorten it", async (t) => {
	const h = harness(t, "app", { realTiming: true });
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);

	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	// The host's next look is 5 seconds after its first, and then it is held. The file is looked at 2.5 seconds after the result went out, and the batch window is 2 seconds.
	await until(() => h.sent.length === 2, 10_000);
	assert.match(h.sent[1].message.content, /\ncomplete: review \(id [\w-]+, round 0, update 1\)\n/);
});

test("a reload keeps the look at the file: the monitor that takes the child over, with its result out, looks again", async (t) => {
	const h = harness(t, "app", { timing: { fileMs: 40 } });
	await h.start();
	const first = h.hosts.gate("first");
	const parked = h.hosts.gate("parked");
	const parkedAgain = h.hosts.gate("parked-again");
	// Before the reload: the child stopped, and the monitor is held. After it: the child is still stopped, and the monitor is held in the wait after that.
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: parked, stdout: HC_DONE }, { stdout: HC_DONE }, { gate: parkedAgain, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), interim]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");
	await until(() => h.waits().length === 4);
	writeSession(child.sessionDir, [user("task"), interim, ...worked, final]);
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.equal(h.sent.length, 1, "the old runtime sent nothing more");
});
