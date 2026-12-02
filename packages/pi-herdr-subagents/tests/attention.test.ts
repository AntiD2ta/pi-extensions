import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { childOf, HC_BLOCKED, HC_DONE, HC_ERROR, HC_TIMEOUT, harness, hcExited, startParams } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

const intro = "Subagent report (automatic, not from the user):";
const hostSaid = "Host said: reason status, status blocked";
const tuiBlocked = JSON.stringify({ result: { agent: { name: "review", status: "blocked" } } });
const tuiIdle = JSON.stringify({ result: { agent: { name: "review", status: "idle" } } });
const tuiWorking = JSON.stringify({ result: { agent: { name: "review", status: "working" } } });
const normalWait = ["herdr", "agent", "wait", "review", "--timeout", "240000"];
const waitForWork = ["herdr", "agent", "wait", "review", "--until", "working", "--timeout", "240000"];

test("App: a blocked child is reported once per blocked episode, and its result still arrives", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const working = h.hosts.gate("working");
	const done = h.hosts.gate("done");
	// Blocked twice in a row, then working, then blocked twice again, then finished.
	h.hosts.respond("hc wait|review", [
		{ stdout: HC_BLOCKED },
		{ stdout: HC_BLOCKED },
		{ gate: working, stdout: HC_TIMEOUT },
		{ stdout: HC_BLOCKED },
		{ stdout: HC_BLOCKED },
		{ gate: done, stdout: HC_DONE },
	]);
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("task"), toolUse()]);

	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 3);
	assert.equal(h.sent.length, 1, "the second blocked answer in the same episode says nothing");
	assert.equal(h.sent[0].message.content, `${intro}\n\nblocked: review needs a person\n${hostSaid}\nSession file: ${file}`);
	assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.sent[0].message.customType, "subagent-result");
	assert.equal(h.sent[0].message.display, true);
	const [first] = h.sent[0].message.details.results;
	assert.deepEqual([first.notice, first.child.name, first.child.status, first.child.delivered, first.verdict.status], ["blocked", "review", "pending", false, "pending"]);

	h.hosts.open(working);
	await until(() => h.sent.length === 2);
	await until(() => h.waits().length === 6);
	assert.equal(h.sent.length, 2, "a new episode is reported once more");
	assert.match(h.sent[1].message.content, /^Subagent report \(automatic, not from the user\):\n\nblocked: review needs a person/);

	writeSession(child.sessionDir, [user("task"), toolUse(), assistant("unblocked and done", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 3);
	assert.equal(h.sent[2].message.content, `${intro}\n\ncomplete: review\n\nunblocked and done`);
	assert.equal(h.sent[2].message.details.results[0].notice, undefined, "a result is not a notice");

	// The notice is on record until the child works again, and the result clears it.
	assert.deepEqual(h.session.children().map(([event, record]) => [event, record.notice]), [
		["start", undefined],
		["notice", "blocked"],
		["notice", undefined],
		["notice", "blocked"],
		["result", undefined],
	]);
});

test("a blocked child's notice goes out in the same batch as another child's result", async (t) => {
	// The window must outlast the two answers, which a loaded machine can spread over a second or more.
	const h = harness(t, "app", { timing: { batchMs: 4000 } });
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b") };
	h.hosts.respond("hc wait|a", { gate: gates.a, stdout: HC_BLOCKED });
	h.hosts.respond("hc wait|b", { gate: gates.b, stdout: HC_DONE });
	const a = childOf(await h.call({ ...startParams, name: "a" }));
	const b = childOf(await h.call({ ...startParams, name: "b" }));
	writeSession(a.sessionDir, [user("x"), toolUse()]);
	writeSession(b.sessionDir, [user("x"), assistant("b is done", "stop")]);
	h.hosts.open(gates.a);
	h.hosts.open(gates.b);
	await until(() => h.sent.length === 1);
	const content = h.sent[0].message.content;
	assert.match(content, /blocked: a needs a person/);
	assert.match(content, /complete: b\n\nb is done/);
	assert.ok(content.includes("\n\n---\n\n"));
	assert.deepEqual(h.sent[0].message.details.results.map((result) => [result.child.name, result.notice]).sort(), [["a", "blocked"], ["b", undefined]]);
});

test("a notice that waits out the batch window is replaced by the child's result", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 1500 } });
	const blocked = h.hosts.gate("blocked");
	const done = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", [{ gate: blocked, stdout: HC_BLOCKED }, { gate: done, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	h.hosts.open(blocked);
	await until(() => h.waits().length === 2);
	writeSession(child.sessionDir, [user("x"), assistant("finished at once", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 1, 30_000);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: review\n\nfinished at once`);
	await sleep(500);
	assert.equal(h.sent.length, 1);
});

test("a notice not yet sent is dropped when the child works again", async (t) => {
	// The window must outlast the two host answers it waits for, which a loaded machine can slow a lot.
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 3000 } });
	const blocked = h.hosts.gate("blocked");
	const working = h.hosts.gate("working");
	h.hosts.respond("hc wait|review", [{ gate: blocked, stdout: HC_BLOCKED }, { gate: working, stdout: HC_TIMEOUT }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	h.hosts.open(blocked);
	await until(() => h.waits().length === 2);
	h.hosts.open(working);
	await until(() => h.waits().length >= 3);
	await sleep(3500);
	assert.equal(h.sent.length, 0, "it was only blocked for a moment");
});

test("a reload in the middle of a blocked episode does not repeat the notice", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	await h.start();
	const stuck = h.hosts.gate("stuck");
	// Before the reload: blocked, then held. After it: still blocked, then working, then blocked again.
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate: stuck, stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }, { stdout: HC_TIMEOUT }, { stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	await until(() => h.session.children().some(([event, record]) => event === "notice" && record.notice === "blocked"));
	await until(() => h.waits().length === 2);
	await h.shutdown("reload");

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	await until(() => h.waits().length >= 5);
	await sleep(600);
	assert.equal(next.sent.length, 1, "only the second episode is reported after the reload");
});

test("App: a child that exited without a result fails with its exit code and stops being watched", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(137) });
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\nfailed: review: the child exited with code 137\nSession file: ${file}`);
	assert.equal(h.sent[0].message.details.results[0].child.status, "failed");
	await sleep(300);
	assert.equal(h.waits().length, 1, "an exited child settles, so the loop ends");
	assert.equal(h.sent.length, 1);
});

test("App: a child killed by a signal fails with the signal", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "exit", exit_code: null, signal: "SIGKILL", status: "done" }) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: the child was killed by signal SIGKILL/);
});

test("App: a result in the session file beats an exit", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("it finished, then it exited", "stop")]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /^Subagent report \(automatic, not from the user\):\n\ncomplete: review\n\nit finished, then it exited/);
});

test("App: a terminal the host no longer has fails the child at once, with the host's words", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { code: 3, stderr: "no such terminal\n" });
	h.hosts.respond("hc get", { code: 3, stderr: "not found" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: gone \(not found\)/);
	assert.equal(h.waits().length, 1, "no waiting for three failures once the host says the child is gone");
});

test("App: a terminal that has finished counts as gone", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { code: 11, stderr: "finished" });
	h.hosts.respond("hc get", { stdout: '{"address":"t-review","state":"finished"}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: gone \(the terminal is finished\)/);
});

test("TUI: an agent that has gone fails the child at once", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	h.hosts.respond("herdr agent get", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: gone \(.*agent_not_found/);
	assert.equal(h.waits().length, 1);
});

test("App: an error is reported once, and the child fails only if it is still in error and not working on the next look", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_ERROR });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[0].message.content, /^Subagent report \(automatic, not from the user\):\n\nerror: review reported an error\. Pi retries some errors, so it is still watched/);
	assert.equal(h.sent[0].message.details.results[0].notice, "error");
	assert.match(h.sent[1].message.content, /failed: review: the child is in error and not working \(reason status, status error\)/);
	assert.equal(h.sent[1].message.details.results[0].notice, undefined);
	await sleep(300);
	assert.equal(h.waits().length, 2, "the failure settles the child");
});

test("App: a child that recovers from an error is not failed", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const recovered = h.hosts.gate("recovered");
	const done = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", [{ stdout: HC_ERROR }, { gate: recovered, stdout: HC_TIMEOUT }, { gate: done, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	h.hosts.open(recovered);
	await until(() => h.waits().length === 3);
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("retried and done", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: review\n\nretried and done`);
});

for (const [label, answer] of [["blocked", HC_BLOCKED], ["idle without a result", HC_DONE]] as const) {
	test(`App: a child that stays ${label} is asked about after a growing pause, not every cycle`, async (t) => {
		const h = harness(t, "app", { timing: { cycleMs: 100 } });
		h.hosts.respond("hc wait|review", { stdout: answer });
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), toolUse()]);
		await until(() => h.waits().length >= 2);
		const before = h.waits().length;
		const started = Date.now();
		await sleep(2200);
		// Pauses of 0.1, 0.3, 1.2 and 4.8 s: a fixed pause of one cycle would have asked about twenty times.
		assert.ok(h.waits().length - before <= 4, `${h.waits().length - before} more waits in ${Date.now() - started} ms`);
	});
}

test("App: the pause starts again once the child has worked", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 100 } });
	// Three stops build the pause up to 1.2 s. Then the child works, and blocks twice more.
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }, { stdout: HC_TIMEOUT }, { stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 7, 60_000);
	const times = h.waitTimes();
	// Without the reset the pause after the fifth wait would be 4.8 s, and the seventh wait would come ten seconds after the fourth.
	assert.ok(times[6] - times[3] < 5000, `${times[6] - times[3]} ms from the wait that found the child working to the seventh`);
});

test("App: the pause starts again when the status changes", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 100 } });
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { stdout: HC_DONE }, { stdout: HC_DONE }, { stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 6, 60_000);
	const times = h.waitTimes();
	assert.ok(times[5] - times[3] < 5000, `${times[5] - times[3]} ms from the first blocked answer to the sixth wait`);
});

test("TUI: a blocked agent is reported, then waited on for work and not polled", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const working = h.hosts.gate("working");
	const done = h.hosts.gate("done");
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiBlocked }, { gate: done, stdout: tuiIdle }]);
	h.hosts.respond("herdr agent wait|working", [{ gate: working, stdout: tuiWorking }]);
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("x"), toolUse()]);

	await until(() => h.sent.length === 1);
	await sleep(800);
	assert.equal(h.sent[0].message.content, `${intro}\n\nblocked: review needs a person\nHost said: ${tuiBlocked}\nSession file: ${file}`);
	assert.deepEqual(h.waits(), [normalWait, waitForWork], "one wait for the stop, then one wait for work that holds until the agent works");

	// The person answers, the agent works, and the monitor goes back to waiting for its stop.
	h.hosts.open(working);
	await until(() => h.waits().length === 3);
	assert.deepEqual(h.waits()[2], normalWait);
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("answered and done", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: review\n\nanswered and done`);
});

test("TUI: an agent that is idle without a result is waited on for work, with no notice", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiIdle });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	await sleep(800);
	assert.deepEqual(h.waits(), [normalWait, waitForWork]);
	assert.equal(h.sent.length, 0);
});

test("TUI: an answer without a readable status is a plain stop", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: "{}" });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	await sleep(500);
	assert.deepEqual(h.waits(), [normalWait, waitForWork]);
	assert.equal(h.sent.length, 0);
});

test("TUI: a result that lands while the agent is waited on for work is still delivered", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40 } });
	const timedOut = h.hosts.gate("timed-out");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiIdle });
	h.hosts.respond("herdr agent wait|working", { gate: timedOut, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length === 2);
	// The agent finished between two looks, so it never showed up as working.
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("quick", "stop")]);
	h.hosts.open(timedOut);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: review\n\nquick/);
});

test("result on a child that reported an error says so", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60_000 } });
	h.hosts.respond("hc wait|review", { stdout: HC_ERROR });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^pending: review reported an error and may recover\./);
});

test("App: a stop answer that says the child is working is not a stop", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const done = h.hosts.gate("done");
	const message = JSON.stringify({ ended: true, reason: "message", status: "working" });
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { stdout: message }, { stdout: HC_BLOCKED }, { gate: done, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent.length, 2, "working in between ended the first episode, so the next blocked answer is a new one");
});

test("App: a child that goes from blocked to idle and back to blocked is reported again", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const gate = h.hosts.gate("gate");
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { stdout: HC_DONE }, { stdout: HC_BLOCKED }, { gate, stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /blocked: review needs a person/);
	assert.deepEqual(h.session.children().map(([event, record]) => [event, record.notice]), [
		["start", undefined],
		["notice", "blocked"],
		["notice", undefined],
		["notice", "blocked"],
	]);
});

test("a steer starts a new episode: a child that blocks again after it is reported again", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const gate = h.hosts.gate("gate");
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate, stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	const [blocked] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([blocked.status, blocked.delivered, blocked.notice], ["pending", false, "blocked"], "a notice is not a result");
	await h.call({ action: "steer", name: "review", message: "answer the question" });
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /blocked: review needs a person/);
});

test("reading a result ends the episode too", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60_000, batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_BLOCKED });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.session.children().some(([event, record]) => event === "notice" && record.notice === "blocked"));
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("done anyway", "stop")]);
	assert.equal(childOf(await h.call({ action: "result", name: "review" })).notice, undefined);
	assert.equal(h.session.children().at(-1)?.[1].notice, undefined);
});

test("TUI: an agent still stopped when its wait for work times out keeps its notice and its note", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	h.hosts.respond("herdr agent wait|review", { stdout: tuiBlocked });
	h.hosts.respond("herdr agent wait|working", { code: 1, stderr: '{"error":{"code":"timeout"}}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 5);
	assert.equal(h.sent.length, 1, "a timeout is not news");
	assert.match((await h.call({ action: "list" })).content[0].text, /host said: .*blocked/);
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.notice, "blocked", "the episode goes on");
});

test("TUI: an agent that goes while it is waited on for work fails the child", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	h.hosts.respond("herdr agent wait|review", { stdout: tuiIdle });
	h.hosts.respond("herdr agent wait|working", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	h.hosts.respond("herdr agent get", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: gone \(.*agent_not_found/);
});

const workingAnswers: Array<[string, string]> = [
	["a timeout that says working", HC_TIMEOUT],
	["a timeout that says nothing else", JSON.stringify({ ended: false, reason: "timeout" })],
	["a message that says the child is working", JSON.stringify({ ended: true, reason: "message", status: "working" })],
];

for (const [label, answer] of workingAnswers) {
	test(`App: ${label} means the child is working, so it is asked again after one cycle, not a growing pause`, async (t) => {
		const h = harness(t, "app", { timing: { cycleMs: 400 } });
		h.hosts.respond("hc wait|review", { stdout: answer });
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), toolUse()]);
		// A growing pause would put the fifth wait 25 seconds in. One cycle each puts it about 1.6 seconds in.
		await until(() => h.waits().length >= 5, 20_000);
	});
}

test("App: the pause stops growing at 48 cycles", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 6, 60_000);
	const times = h.waitTimes();
	// Pauses of 1, 3, 12 and 48 cycles, then 48 again. The fifth pause is 2.9 seconds, and a pause that wrapped round would be 0.06.
	assert.ok(times[5] - times[4] >= 1800, `${times[5] - times[4]} ms between the fifth and sixth waits`);
});

test("App: an empty signal and no exit code is not an exit", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "status", exit_code: null, signal: "", status: "done" }) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 3);
	await sleep(300);
	assert.equal(h.sent.length, 0);
	assert.equal(h.calls().some((call) => call[1] === "rm"), false, "nothing is removed");
});

test("App: an exit with no code is still an exit", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "exit", exit_code: null, signal: null }) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review: the child exited\n/);
});

const statusShapes: Array<[string, unknown]> = [
	["a status field", { status: "blocked" }],
	["an agent_status field", { result: { agent: { agent_status: "blocked" } } }],
	["a state field", { result: { pane: { state: "blocked" } } }],
	["a status in a list", { result: { agents: [{ status: "blocked" }] } }],
	["a capitalized status", { result: { agent: { status: "BLOCKED" } } }],
	["a word that is not a status before the real one", { result: { status: "ok", agent: { status: "blocked" } } }],
	["strings and nulls before the status", { result: { name: "review", pid: 12, parent: null, agent: { status: "blocked" } } }],
];

for (const [label, shape] of statusShapes) {
	test(`TUI: the status is found in ${label}`, async (t) => {
		const h = harness(t, "tui", { timing: { batchMs: 100 } });
		h.hosts.respond("herdr agent wait|review", { stdout: JSON.stringify(shape) });
		h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), toolUse()]);
		await until(() => h.sent.length === 1);
		assert.match(h.sent[0].message.content, /blocked: review needs a person/);
	});
}

test("TUI: a status word that is not an agent status is ignored", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: JSON.stringify({ result: { status: "ok", agent: { state: "sleeping" } } }) });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	await sleep(400);
	assert.equal(h.sent.length, 0);
});
