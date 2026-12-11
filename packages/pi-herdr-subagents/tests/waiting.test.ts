import assert from "node:assert/strict";
import test from "node:test";

import { childOf, fenced, HC_BLOCKED, HC_DONE, harness, intro, labelOf, startParams, untilSettled, untilWaits } from "./harness.ts";
import { assistant, toolResult, toolUse, until, user, writeSession, written } from "./support.ts";

const WAKE = { triggerTurn: true, deliverAs: "followUp" };
const QUIET = { triggerTurn: false, deliverAs: "followUp" };

/** A final reply, written `seconds` after the fixtures' common time. */
const reply = (text: string, seconds = 1) => written(assistant(text, "stop"), seconds);

/** What a child does between two replies. */
const worked = [toolUse(), toolResult()];

test("a reply that starts with WAITING: is sent without waking the parent, and the next reply that does not wakes it", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "WAITING: the reviewers are running")}`);
	assert.deepEqual(h.sent[0].options, QUIET);

	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running"), ...worked, reply("FINAL: no findings", 2)]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.deepEqual(h.sent[1].options, WAKE);
});

test("a reply sent without a wake counts as delivered: Pi appends it at once, and tells no extension that it ended", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running")]);
	await until(() => h.sent.length === 1);

	assert.equal(h.sent[0].options?.triggerTurn, false);
	assert.ok(h.session.entries.some((entry) => entry.type === "custom_message" && entry.customType === "subagent-result"), "the transcript holds it");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.delivered, true);
});

test("any reply can be interim, a first one or an update: only a reply that is not wakes the parent", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	const gates = [h.hosts.gate("first"), h.hosts.gate("second"), h.hosts.gate("third")];
	h.hosts.respond("hc wait|review", gates.map((gate) => ({ gate, stdout: HC_DONE })));
	const child = childOf(await h.call(startParams));
	const first = reply("FINAL: nothing to wait for yet");
	const second = reply("WAITING: one more reviewer to hear from", 2);
	writeSession(child.sessionDir, [user("task"), first]);
	h.hosts.open(gates[0]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("task"), first, ...worked, second]);
	h.hosts.open(gates[1]);
	await until(() => h.sent.length === 2);
	writeSession(child.sessionDir, [user("task"), first, ...worked, second, ...worked, reply("FINAL: done", 3)]);
	h.hosts.open(gates[2]);
	await until(() => h.sent.length === 3);

	assert.deepEqual(h.sent.map((sent) => sent.options), [WAKE, QUIET, WAKE]);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "WAITING: one more reviewer to hear from")}`);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 3, "each reply is sent once");
});

test("only a reply that starts with WAITING: is interim: after leading whitespace, in capitals, with the colon", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20 } });
	h.hosts.respond("hc wait", { stdout: HC_DONE });
	const cases: Array<[string, typeof QUIET]> = [
		["WAITING: the reviewers are running", QUIET],
		["\n \tWAITING: after whitespace", QUIET],
		["waiting: not in capitals", WAKE],
		["WAITING for the reviewers, with no colon", WAKE],
		["Still WAITING: not at the start", WAKE],
		["FINAL: WAITING: not at the start either", WAKE],
	];
	for (const [index, [text, options]] of cases.entries()) {
		const child = childOf(await h.call({ ...startParams, name: `case-${index}` }));
		writeSession(child.sessionDir, [user("task"), reply(text)]);
		await until(() => h.sent.length === index + 1);
		assert.deepEqual(h.sent[index].options, options, JSON.stringify(text));
	}
});

/** Start the children, each with its reply written to its session and its host wait held until its gate opens. Returns the gates. */
async function startReplying(h: ReturnType<typeof harness>, replies: Record<string, ReturnType<typeof reply>>) {
	const gates: Record<string, string> = {};
	for (const name of Object.keys(replies)) {
		gates[name] = h.hosts.gate(name);
		h.hosts.respond(`hc wait|${name}`, { gate: gates[name], stdout: HC_DONE });
	}
	for (const [name, entry] of Object.entries(replies)) writeSession(childOf(await h.call({ ...startParams, name })).sessionDir, [user("task"), entry]);
	return gates;
}

/** The names of the children a message carries, sorted. */
const named = (sent: { message: { details: { results: Array<{ child: { name: string } }> } } }) => sent.message.details.results.map((result) => result.child.name).sort();

/** Let the children settle one after the other, in this order, while the parent is in a run, so that their reports go out together when it settles. */
async function settleInOrder(h: ReturnType<typeof harness>, gates: Record<string, string>, names: string[]) {
	await h.startRun();
	for (const name of names) {
		h.hosts.open(gates[name]);
		await untilSettled(h, name);
	}
	await h.endRun();
}

test("children that settle together go out in one message, which wakes the parent if any of them needs it, whichever settles first", async (t) => {
	const h = harness(t, "app");
	const gates = await startReplying(h, {
		a: reply("WAITING: a waits"),
		b: reply("WAITING: b waits"),
		c: reply("WAITING: c waits"),
		d: reply("FINAL: d is done"),
		e: reply("FINAL: e is done"),
		f: reply("WAITING: f waits"),
	});

	await settleInOrder(h, gates, ["a", "b"]);
	await settleInOrder(h, gates, ["c", "d"]);
	await settleInOrder(h, gates, ["e", "f"]);

	assert.deepEqual(h.sent.map(named), [["a", "b"], ["c", "d"], ["e", "f"]]);
	assert.deepEqual(
		h.sent.map((sent) => sent.options),
		[QUIET, WAKE, WAKE],
		"two interim replies are quiet, and one reply that is not wakes the parent for both",
	);
});

test("a failure in a batch with an interim reply wakes the parent, whichever settles first", async (t) => {
	const h = harness(t, "app");
	const gates = await startReplying(h, {
		a: reply("WAITING: a waits"),
		b: written(assistant("half a reply", "aborted"), 1),
		c: written(assistant("half a reply", "aborted"), 1),
		d: reply("WAITING: d waits"),
	});

	await settleInOrder(h, gates, ["a", "b"]);
	await settleInOrder(h, gates, ["c", "d"]);

	assert.deepEqual(h.sent.map(named), [["a", "b"], ["c", "d"]]);
	assert.match(h.sent[0].message.content, /failed: b \(id [\w-]+, round 0\): child turn was aborted/);
	assert.deepEqual(
		h.sent.map((sent) => sent.options),
		[WAKE, WAKE],
		"a failure wakes the parent, first in the batch or last",
	);
});

test("a notice in a batch with an interim reply wakes the parent", async (t) => {
	const h = harness(t, "app");
	const gates = { blocked: h.hosts.gate("blocked"), waits: h.hosts.gate("waits") };
	h.hosts.respond("hc wait|blocked", { gate: gates.blocked, stdout: HC_BLOCKED });
	h.hosts.respond("hc wait|waits", { gate: gates.waits, stdout: HC_DONE });
	const blocked = childOf(await h.call({ ...startParams, name: "blocked" }));
	const waits = childOf(await h.call({ ...startParams, name: "waits" }));
	writeSession(blocked.sessionDir, [user("task"), toolUse()]);
	writeSession(waits.sessionDir, [user("task"), reply("WAITING: it waits")]);
	// The parent is in a run, so what settles waits together, however long the window is. A notice is queued when the record shows it.
	await h.startRun();
	h.hosts.open(gates.blocked);
	h.hosts.open(gates.waits);
	await untilSettled(h, "waits");
	await until(async () => (await h.call({ action: "list" })).details.children?.find((child) => child.name === "blocked")?.notice === "blocked");
	await h.endRun();

	assert.equal(h.sent.length, 1);
	assert.deepEqual(h.sent[0].message.details.results.map((result) => [result.child.name, result.notice]).sort(), [["blocked", "blocked"], ["waits", undefined]]);
	assert.deepEqual(h.sent[0].options, WAKE);
});

test("a reply that was sent without a wake is in the transcript: a reload sends nothing more, and the next final reply is its update", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running")]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await next.endRun();
	assert.equal(next.sent.length, 0, "the transcript has it");
	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.delivered, true);

	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running"), ...worked, reply("FINAL: no findings", 2)]);
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, updates: 1 })}\n${fenced("review", "FINAL: no findings")}`);
	assert.deepEqual(next.sent[0].options, WAKE);
});

test("a reply that never reached the transcript is sent again after a reload, and is still interim", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	// Pi dies before it writes the message.
	h.hold = true;
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), reply("WAITING: the reviewers are running")]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, h.sent[0].message.content);
	assert.deepEqual(next.sent[0].options, QUIET);
});
