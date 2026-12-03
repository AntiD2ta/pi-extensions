import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { childOf, fenced, HC_BLOCKED, HC_DONE, HC_ERROR, HC_TIMEOUT, harness, hcExited, intro, labelOf, startParams, untilSettled, untilWaits } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

const hostSaid = "Host said: reason status, status blocked";
/** What `herdr agent wait` answers: the status is at result.agent.agent_status. */
const tuiAnswer = (status: string) => JSON.stringify({ result: { agent: { name: "review", agent_status: status, agent_session: { value: "/agent/session.jsonl" } } } });
const tuiBlocked = tuiAnswer("blocked");
const tuiIdle = tuiAnswer("idle");
const tuiWorking = tuiAnswer("working");
const tuiError = tuiAnswer("error");
const normalWait = (hostName: string) => ["herdr", "agent", "wait", hostName, "--timeout", "240000"];
const waitForWork = (hostName: string) => ["herdr", "agent", "wait", hostName, "--until", "working", "--timeout", "240000"];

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
	assert.equal(h.sent[0].message.content, `${intro}\n\nblocked: ${labelOf(child)} needs a person\n${hostSaid}\nSession file: ${file}`);
	assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.sent[0].message.customType, "subagent-result");
	assert.equal(h.sent[0].message.display, true);
	const [first] = h.sent[0].message.details.results;
	assert.deepEqual([first.notice, first.child.name, first.child.status, first.child.delivered, first.verdict.status], ["blocked", "review", "pending", false, "pending"]);

	h.hosts.open(working);
	await until(() => h.sent.length === 2);
	await until(() => h.waits().length === 6);
	assert.equal(h.sent.length, 2, "a new episode is reported once more");
	assert.match(h.sent[1].message.content, new RegExp(`^${intro.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\nblocked: review \\(id [\\w-]+, round 0\\) needs a person`));

	writeSession(child.sessionDir, [user("task"), toolUse(), assistant("unblocked and done", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 3);
	assert.equal(h.sent[2].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "unblocked and done")}`);
	assert.equal(h.sent[2].message.details.results[0].notice, undefined, "a result is not a notice");
});

test("a blocked child's notice goes out in the same batch as another child's result", async (t) => {
	const h = harness(t, "app");
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b") };
	h.hosts.respond("hc wait|a", { gate: gates.a, stdout: HC_BLOCKED });
	h.hosts.respond("hc wait|b", { gate: gates.b, stdout: HC_DONE });
	const a = childOf(await h.call({ ...startParams, name: "a" }));
	const b = childOf(await h.call({ ...startParams, name: "b" }));
	writeSession(a.sessionDir, [user("x"), toolUse()]);
	writeSession(b.sessionDir, [user("x"), assistant("b is done", "stop")]);
	// The parent is in a run, so what settles waits together, however long the window is. A notice is queued when the record shows it.
	await h.startRun();
	h.hosts.open(gates.a);
	h.hosts.open(gates.b);
	await untilSettled(h, "b");
	await until(async () => (await h.call({ action: "list" })).details.children?.find((child) => child.name === "a")?.notice === "blocked");
	await h.endRun();
	assert.equal(h.sent.length, 1);
	const content = h.sent[0].message.content;
	assert.match(content, /blocked: a \(id [\w-]+, round \d+\) needs a person/);
	assert.match(content, /complete: b \(id [\w-]+, round \d+\)\n<subagent-output name="b">\nb is done/);
	assert.ok(content.includes("\n\n---\n\n"));
	assert.deepEqual(h.sent[0].message.details.results.map((result) => [result.child.name, result.notice]).sort(), [["a", "blocked"], ["b", undefined]]);
});

test("a notice that waits for the parent is replaced by the child's result", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40 } });
	const blocked = h.hosts.gate("blocked");
	const done = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", [{ gate: blocked, stdout: HC_BLOCKED }, { gate: done, stdout: HC_DONE }]);
	// The parent is in a run, so the notice waits, however long the window is.
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	h.hosts.open(blocked);
	await until(() => h.waits().length === 2);
	await until(async () => (await h.call({ action: "list" })).details.children?.[0].notice === "blocked");
	writeSession(child.sessionDir, [user("x"), assistant("finished at once", "stop")]);
	h.hosts.open(done);
	await untilSettled(h);
	await h.endRun();
	assert.equal(h.sent.length, 1, "one message, and the notice is not in it");
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "finished at once")}`);
});

test("a notice not yet sent is dropped when the child works again", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40 } });
	const blocked = h.hosts.gate("blocked");
	const working = h.hosts.gate("working");
	h.hosts.respond("hc wait|review", [{ gate: blocked, stdout: HC_BLOCKED }, { gate: working, stdout: HC_TIMEOUT }]);
	// The parent is in a run, so the notice waits, however long the window is.
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	h.hosts.open(blocked);
	await until(async () => (await h.call({ action: "list" })).details.children?.[0].notice === "blocked");
	h.hosts.open(working);
	await until(async () => (await h.call({ action: "list" })).details.children?.[0].notice === undefined);
	await h.endRun();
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
	await until(() => h.waits().length === 2);
	await h.shutdown("reload");

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	await until(() => next.sent.length === 1);
	await untilWaits(h, 2);
	assert.equal(next.sent.length, 1, "only the second episode is reported after the reload");
});

test("App: a child that exited without a result fails with its exit code and stops being watched", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(137) });
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: the child exited with code 137\nSession file: ${file}`);
	assert.equal(h.sent[0].message.details.results[0].child.status, "failed");
	assert.equal(h.waits().length, 1, "an exited child is over, so the loop ends");
	assert.equal(h.sent.length, 1);
});

test("App: a child killed by a signal fails with the signal", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "exit", exit_code: null, signal: "SIGKILL", status: "done" }) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): the child was killed by signal SIGKILL/);
});

test("App: a result in the session file beats an exit", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("it finished, then it exited", "stop")]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "it finished, then it exited")}`);
});

test("App: a terminal the host no longer has fails the child at once, with the host's words", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { code: 3, stderr: "no such terminal\n" });
	h.hosts.respond("hc get", { code: 3, stderr: "not found" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): gone \(not found\)/);
	assert.equal(h.waits().length, 1, "no waiting for three failures once the host says the child is gone");
});

test("App: a terminal that has finished counts as gone", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { code: 11, stderr: "finished" });
	h.hosts.respond("hc get", { stdout: '{"address":"t-review","state":"finished"}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): gone \(the terminal is finished\)/);
});

test("TUI: an agent that has gone fails the child at once", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	h.hosts.respond("herdr agent get", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): gone \(.*agent_not_found/);
	assert.equal(h.waits().length, 1);
});

test("App: an error is reported once, and the child fails only if it is still in error and not working on the next look", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const next = h.hosts.gate("next-look");
	h.hosts.respond("hc wait|review", [{ stdout: HC_ERROR }, { gate: next, stdout: HC_ERROR }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(next);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[0].message.content, /\n\nerror: review \(id [\w-]+, round 0\) reported an error\. Pi retries some errors, so it is still watched/);
	assert.equal(h.sent[0].message.details.results[0].notice, "error");
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working \(reason status, status error\)/);
	assert.equal(h.sent[1].message.details.results[0].notice, undefined);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 2, "the failure is the last word");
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
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "retried and done")}`);
});

test("App: a provider error in the child's file is one notice, and the child keeps being watched until it recovers", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const retrying = h.hosts.gate("retrying");
	const done = h.hosts.gate("done");
	// Pi persists the error before it retries. The host says it stopped, then that it works again, then that it stopped.
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { gate: retrying, stdout: HC_TIMEOUT }, { gate: done, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);

	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /\n\nerror: review \(id [\w-]+, round 0\) reported an error\./);
	assert.deepEqual(h.sent[0].message.details.results.map((result) => [result.notice, result.verdict.status]), [["error", "failed"]]);
	h.hosts.open(retrying);
	await until(() => h.waits().length === 3);
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" }), assistant("recovered", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "recovered")}`);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 2, "it was never reported as failed");
});

test("App: a provider error that the host no longer shows the child working on fails the child with the error's own words", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const next = h.hosts.gate("next-look");
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { gate: next, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "context window exceeded" })]);
	await until(() => h.sent.length === 1);
	h.hosts.open(next);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[0].message.content, /error: review \(id [\w-]+, round \d+\) reported an error\./);
	assert.ok(h.sent[1].message.content.endsWith(`failed: ${labelOf(child)}: child hit an error\n${fenced("review", "context window exceeded")}\nSession file: ${file}`));
});

test("TUI: an error with no sign of work is reported once, and when waiting for work times out the child fails", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const timeout = h.hosts.gate("timeout");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiError });
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	h.hosts.respond("herdr agent get", { stdout: tuiIdle });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(timeout);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[0].message.content, /error: review \(id [\w-]+, round \d+\) reported an error\./);
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
});

test("TUI: when waiting for work times out after an error notice, the host is asked once more, and a child it shows working is not failed", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const timeout = h.hosts.gate("timeout");
	// The wait for work missed it: the agent is working again by the time it is asked.
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiError }, { sleepMs: 600_000 }]);
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	h.hosts.respond("herdr agent get", { stdout: tuiWorking });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length === 2);
	assert.deepEqual(h.probes(), [], "the host is not asked while the wait for work runs");
	// What is queued from here on goes out when the parent's run settles, so a failure that was wrongly decided cannot hide in a window.
	await h.startRun();
	h.hosts.open(timeout);

	await until(() => h.waits().length === 3);
	assert.deepEqual(h.probes(), [["herdr", "agent", "get", child.hostName]], "asked once, before anything was decided");
	assert.deepEqual(h.waits()[2], normalWait(child.hostName), "the monitor is back to waiting for the child's stop");
	await h.endRun();
	assert.equal(h.sent.length, 1, "no failure");
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^pending: review \(id [\w-]+, round 0\) is still working\./, "and the episode is over: it is working, not in error");
});

test("TUI: when the host shows the agent not working after the wait for work times out, the child fails", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const timeout = h.hosts.gate("timeout");
	// After the failure the monitor goes on watching for the child's end; later waits hold, so only the deciding probe is counted.
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiError }, { sleepMs: 600_000 }]);
	h.hosts.respond("herdr agent wait|working", [{ gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' }, { sleepMs: 600_000 }]);
	h.hosts.respond("herdr agent get", { stdout: tuiIdle });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(timeout);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
	assert.equal(h.probes().length, 1);
});

test("TUI: a status probe that fails is unknown, not 'not working': the child is not failed on it, and fails once a probe says it is not working", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const timeout = h.hosts.gate("timeout");
	const second = h.hosts.gate("second-probe");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiError });
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	h.hosts.respond("herdr agent get", [{ code: 1, stderr: "cannot reach the host\n" }, { gate: second, stdout: tuiIdle }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);

	h.hosts.open(timeout);
	// The first probe failed. The monitor goes back to waiting for work, which times out again, and asks again.
	await until(() => h.probes().length === 2);
	assert.equal(h.sent.length, 1, "a probe that failed says nothing, so the child was not failed on it");

	h.hosts.open(second);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
	assert.ok(h.waits().filter((call) => call.includes("--until")).length >= 2, "the monitor went on waiting for the agent to work in between");
});

test("TUI: after a reload in the middle of an error episode the monitor waits for work first, and fails the child only when the host shows it not working", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	await h.start();
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiError }, { sleepMs: 600_000 }]);
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	// After the reload the host still shows the agent stopped, in error, so a plain wait would answer at once.
	const timeout = h.hosts.gate("timeout");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiError });
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	h.hosts.respond("herdr agent get", { stdout: tuiIdle });
	const waits = h.waits().length;

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	try {
		await until(() => h.waits().length > waits);
		assert.deepEqual(h.waits()[waits], waitForWork(child.hostName), "the first look is a wait for the agent to work, as in a live episode");
		assert.equal(next.sent.length, 0, "nothing fails the child before the host has been asked whether it works");
	} finally {
		h.hosts.open(timeout);
	}

	await until(() => next.sent.length === 1);
	assert.match(next.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
});

test("TUI: a status of unknown, which herdr gives an agent it cannot classify, is no answer: an adopted child in an error episode is not failed on it", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	await h.start();
	h.hosts.respond("herdr agent wait|review", [{ stdout: tuiError }, { sleepMs: 600_000 }]);
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	const timeout = h.hosts.gate("timeout");
	const second = h.hosts.gate("second-probe");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiError });
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	// The adoption's own probe, then a probe that says unknown, then one that says the agent is idle.
	h.hosts.respond("herdr agent get", [{ stdout: tuiIdle }, { stdout: tuiAnswer("unknown") }, { gate: second, stdout: tuiIdle }]);

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	try {
		h.hosts.open(timeout);
		await until(() => h.probes().length === 3);
		assert.equal(next.sent.length, 0, "unknown says nothing, so the child was not failed on it");
	} finally {
		h.hosts.open(second);
	}

	await until(() => next.sent.length === 1);
	assert.match(next.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
});

test("TUI: a provider error in the file is a notice first, then a failure if the agent does not work again", async (t) => {
	const h = harness(t, "tui", { timing: { cycleMs: 40, batchMs: 100 } });
	const timeout = h.hosts.gate("timeout");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiIdle });
	h.hosts.respond("herdr agent wait|working", { gate: timeout, code: 1, stderr: '{"error":{"code":"timeout"}}' });
	h.hosts.respond("herdr agent get", { stdout: tuiIdle });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	await until(() => h.sent.length === 1);
	h.hosts.open(timeout);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[0].message.content, /error: review \(id [\w-]+, round \d+\) reported an error\./);
	assert.match(h.sent[1].message.content, /failed: review \(id [\w-]+, round \d+\): child hit an error\n<subagent-output name="review">\noverloaded\n<\/subagent-output>/);
});

test("a reload while the child retries a provider error does not fail it, and the recovered reply arrives", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	await h.start();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	await h.shutdown("reload");
	// The child is working again: its wait times out.
	h.hosts.respond("hc wait|review", { stdout: HC_TIMEOUT });

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	await until(() => h.waits().length >= 4);
	assert.equal(next.sent.length, 0, "still retrying: nothing is failed");
	// Then it recovers, and the host says it stopped.
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" }), assistant("recovered after the reload", "stop")]);
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "recovered after the reload")}`);
});

test("a reload after an error notice fails the child on the first look that does not show it working", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	await h.start();
	h.hosts.respond("hc wait|review", [{ stdout: HC_ERROR }, { sleepMs: 600_000 }]);
	await h.call(startParams);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	// After the reload the host still shows the child stopped.
	h.hosts.respond("hc wait|review", { stdout: HC_ERROR });

	const next = h.load({ timing: { cycleMs: 40, batchMs: 100 } });
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.match(next.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): the child is in error and not working/);
	assert.equal(next.sent.length, 1, "the notice was not sent a second time");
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
	await until(() => h.waits().length >= 7);
	const times = h.waitTimes();
	// Without the reset the pause after the fifth wait would be 4.8 s, and the seventh wait would come ten seconds after the fourth.
	assert.ok(times[6] - times[3] < 5000, `${times[6] - times[3]} ms from the wait that found the child working to the seventh`);
});

test("App: the pause starts again when the status changes", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 100 } });
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { stdout: HC_DONE }, { stdout: HC_DONE }, { stdout: HC_BLOCKED }, { stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 6);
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
	await until(() => h.waits().length >= 2);
	assert.equal(h.sent[0].message.content, `${intro}\n\nblocked: ${labelOf(child)} needs a person\nHost said: ${tuiBlocked}\nSession file: ${file}`);
	assert.deepEqual(h.waits(), [normalWait(child.hostName), waitForWork(child.hostName)], "one wait for the stop, then one wait for work that holds until the agent works");

	// The person answers, the agent works, and the monitor goes back to waiting for its stop.
	h.hosts.open(working);
	await until(() => h.waits().length === 3);
	assert.deepEqual(h.waits()[2], normalWait(child.hostName));
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("answered and done", "stop")]);
	h.hosts.open(done);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "answered and done")}`);
});

test("TUI: an agent that is idle without a result is waited on for work, with no notice", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: tuiIdle });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	// A notice that was queued would go out when the parent's run settles, so none can hide in a window.
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	assert.deepEqual(h.waits(), [normalWait(child.hostName), waitForWork(child.hostName)], "the second wait is the one for work, which holds, so nothing polls");
	await h.endRun();
	assert.equal(h.sent.length, 0);
});

test("TUI: an answer without a status is a plain stop", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: "{}" });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	await h.startRun();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	assert.deepEqual(h.waits(), [normalWait(child.hostName), waitForWork(child.hostName)]);
	await h.endRun();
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
	assert.match(h.sent[0].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nquick/);
});

test("result on a child that reported an error says so", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60_000 } });
	h.hosts.respond("hc wait|review", { stdout: HC_ERROR });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^pending: review \(id [\w-]+, round \d+\) reported an error and may recover\./);
});

test("App: a stop answer that says the child is working is not a stop", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const working = h.hosts.gate("working");
	const blocked = h.hosts.gate("blocked");
	const message = JSON.stringify({ ended: true, reason: "message", status: "working" });
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate: working, stdout: message }, { gate: blocked, stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(working);
	await until(() => h.waits().length >= 3);
	h.hosts.open(blocked);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent.length, 2, "working in between ended the first episode, so the next blocked answer is a new one");
});

test("App: a child that goes from blocked to idle and back to blocked is reported again", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const idle = h.hosts.gate("idle");
	const blocked = h.hosts.gate("blocked");
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate: idle, stdout: HC_DONE }, { gate: blocked, stdout: HC_BLOCKED }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(idle);
	await until(() => h.waits().length >= 3);
	h.hosts.open(blocked);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /blocked: review \(id [\w-]+, round \d+\) needs a person/);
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
	assert.match(h.sent[1].message.content, /blocked: review \(id [\w-]+, round \d+\) needs a person/);
});

test("reading a result ends the episode too", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60_000, batchMs: 100 } });
	h.hosts.respond("hc wait|review", { stdout: HC_BLOCKED });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("done anyway", "stop")]);
	assert.equal(childOf(await h.call({ action: "result", name: "review" })).notice, undefined);
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.notice, undefined);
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
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): gone \(.*agent_not_found/);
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
		// A growing pause would put the fifth wait 25 seconds in. One cycle each puts it about 1.6 seconds in. This bound is shorter than
		// the suite's on purpose: a pause that grew would miss it, and the suite's would let it pass.
		await until(() => h.waits().length >= 5, 20_000);
	});
}

test("App: the pause stops growing at 48 cycles", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 60 } });
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 6);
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
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 0);
	assert.equal(h.calls().some((call) => call[1] === "rm"), false, "nothing is removed");
});

test("App: an exit with no code is still an exit", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "exit", exit_code: null, signal: null }) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): the child exited\n/);
});

for (const status of ["blocked", { state: "blocked" }]) {
	test(`App: hc's status is read from ${typeof status === "string" ? "the status field" : "status.state"}`, async (t) => {
		const h = harness(t, "app", { timing: { batchMs: 100 } });
		h.hosts.respond("hc wait|review", { stdout: JSON.stringify({ ended: true, reason: "status", status }) });
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), toolUse()]);
		await until(() => h.sent.length === 1);
		assert.match(h.sent[0].message.content, /blocked: review \(id [\w-]+, round \d+\) needs a person/);
	});
}

test("TUI: the status is the agent's agent_status", async (t) => {
	const h = harness(t, "tui", { timing: { batchMs: 100 } });
	h.hosts.respond("herdr agent wait|review", { stdout: tuiBlocked });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /blocked: review \(id [\w-]+, round \d+\) needs a person/);
});

test("TUI: a status anywhere else in the answer is not read", async (t) => {
	const h = harness(t, "tui", { timing: { batchMs: 100 } });
	const elsewhere = { status: "blocked", result: { agent: { status: "blocked", state: "blocked" }, pane: { state: "blocked" } } };
	h.hosts.respond("herdr agent wait|review", { stdout: JSON.stringify(elsewhere) });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	await sleep(400);
	assert.equal(h.sent.length, 0);
});
