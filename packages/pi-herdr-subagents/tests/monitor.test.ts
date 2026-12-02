import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

import { envelope } from "../acceptance.ts";
import { childOf, fenced, HC_DONE, HC_TIMEOUT, harness, hcExited, intro, labelOf, startParams, untilSettled } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Start a child whose host wait is held until its gate opens, and return the gate. */
async function startGated(h: ReturnType<typeof harness>, name = "review") {
	const gate = h.hosts.gate(name);
	h.hosts.respond(`hc wait|${name}`, { gate, stdout: HC_DONE });
	const child = childOf(await h.call({ ...startParams, name }));
	return { child, gate };
}

test("App: after start a background monitor waits on the child, and waits again after each timeout", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait", { stdout: HC_TIMEOUT });
	await h.call(startParams);
	await until(() => h.waits().length >= 3);
	for (const call of h.waits()) assert.deepEqual(call, ["hc", "wait", "t-review", "--json", "--timeout", "240"]);
	assert.equal(h.sent.length, 0, "a child that is still working delivers nothing");
});

test("TUI: the monitor waits with herdr agent wait and re-spawns on its timeout error", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait", { code: 1, stderr: '{"error":{"code":"timeout"}}' });
	const child = childOf(await h.call(startParams));
	// More than the three host failures that would make a child lost: a timeout error is not one of them.
	await until(() => h.waits().length >= 6);
	for (const call of h.waits()) assert.deepEqual(call, ["herdr", "agent", "wait", child.hostName, "--timeout", "240000"]);
	assert.equal(h.sent.length, 0);
});

test("a host that answers instantly cannot make the monitor spin", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 300 } });
	h.hosts.respond("hc wait", { stdout: HC_TIMEOUT });
	await h.call(startParams);
	await until(() => h.waits().length >= 2, 60_000);
	const started = Date.now();
	const before = h.waits().length;
	await sleep(1800);
	// Without the pause, each fake would be followed by the next at once, many more than six in this time.
	assert.ok(h.waits().length - before <= 7, `${h.waits().length - before} waits in ${Date.now() - started} ms`);
});

test("App: a finished child is delivered to the parent once, as a follow-up that wakes it", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("Review src/x.ts"), toolUse(), assistant("No findings.", "stop")]);
	assert.equal(h.sent.length, 0);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);

	const [{ message, options }] = h.sent;
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(message.customType, "subagent-result");
	assert.equal(message.display, true);
	assert.equal(message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "No findings.")}`);
	assert.equal(message.details.results.length, 1);
	assert.equal(message.details.results[0].child.name, "review");
	assert.equal(message.details.results[0].child.status, "complete");
	assert.equal(message.details.results[0].verdict.status, "complete");
	assert.ok(!("text" in message.details.results[0].verdict), "the reply stays out of details");
});

test("one delivery per settle: nothing more is sent, though the monitor goes on watching for the child's end", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	const waits = h.waits().length;
	await until(() => h.waits().length > waits);
	await sleep(300);
	assert.equal(h.sent.length, 1, "the host keeps saying the child stopped, and nothing is sent again");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.status, "complete");
	assert.equal(listed.delivered, true);
});

test("TUI: a finished child is delivered the same way", async (t) => {
	const h = harness(t, "tui");
	const gate = h.hosts.gate("review");
	h.hosts.respond("herdr agent wait|review", { gate, stdout: "{}" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("TUI done", "stop")]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "TUI done")}`);
	assert.deepEqual(h.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
});

test("a failed child is delivered with the reason and its session file", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "length", { errorMessage: "Request ran long." })]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: child stopped at its output length limit\n${fenced("review", "Request ran long.")}\nSession file: ${file}`);
	assert.equal(h.sent[0].message.details.results[0].child.status, "failed");
	assert.equal(h.sent[0].message.details.results[0].verdict.status, "failed");
});

test("the report lists the messages sent to the child after its task, the human's included", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [
		user(envelope("task", "task")),
		assistant("first", "stop"),
		user(`<hc from="t1w">${envelope("steer", "also check y", 1)}</hc>`),
		assistant("second", "stop"),
		user("please skip the tests directory"),
		assistant("final answer", "stop"),
	]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	assert.equal(
		h.sent[0].message.content,
		`${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "final answer")}\n\nMessages sent to the child after its task (2):\n- parent: also check y\n- human: please skip the tests directory`,
	);
});

test("a child that stopped working without a reply is not delivered, and is watched again", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 3);
	assert.equal(h.sent.length, 0);
	writeSession(child.sessionDir, [user("x"), toolUse(), assistant("now it is done", "stop")]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /now it is done/);
	await sleep(300);
	assert.equal(h.sent.length, 1);
});

test("a child with no session file yet is not failed, only watched again", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	await h.call(startParams);
	await until(() => h.waits().length >= 3);
	assert.equal(h.sent.length, 0);
});

test("a steer starts a new round: the next result is delivered once more", async (t) => {
	const h = harness(t, "app");
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);

	await h.call({ action: "steer", name: "review", message: "also check y" });
	await until(() => h.waits().length >= 2);
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "also check y", 1)}</hc>`), assistant("second reply", "stop")]);
	h.hosts.open(second);
	await until(() => h.sent.length === 2);

	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf({ ...child, round: 1 })}\n${fenced("review", "second reply")}\n\nMessages sent to the child after its task (1):\n- parent: also check y`);
	assert.equal(h.sent[0].message.details.results[0].child.round, 0, "a sent message keeps the child as it was then");
	assert.equal(h.sent[1].message.details.results[0].child.round, 1);
	await sleep(300);
	assert.equal(h.sent.length, 2);
});

test("children that settle together are delivered in one message, and a later one in the next", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 800 } });
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b"), c: h.hosts.gate("c") };
	for (const [name, gate] of Object.entries(gates)) h.hosts.respond(`hc wait|${name}`, { gate, stdout: HC_DONE });
	for (const name of ["a", "b", "c"]) {
		const child = childOf(await h.call({ ...startParams, name }));
		writeSession(child.sessionDir, [user("x"), assistant(`reply of ${name}`, "stop")]);
	}
	h.hosts.open(gates.a);
	h.hosts.open(gates.b);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: a \(id [\w-]+, round \d+\)\n<subagent-output name="a">\nreply of a/);
	assert.match(h.sent[0].message.content, /complete: b \(id [\w-]+, round \d+\)\n<subagent-output name="b">\nreply of b/);
	assert.ok(h.sent[0].message.content.includes("\n\n---\n\n"), "children are separated");
	assert.deepEqual(h.sent[0].message.details.results.map((result) => result.child.name).sort(), ["a", "b"]);

	h.hosts.open(gates.c);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.content, `${intro}\n\ncomplete: ${labelOf(h.sent[1].message.details.results[0].child)}\n${fenced("c", "reply of c")}`);
});

test("the batch window is about two seconds", async (t) => {
	const h = harness(t, "app", { realTiming: true });
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b") };
	for (const [name, gate] of Object.entries(gates)) h.hosts.respond(`hc wait|${name}`, { gate, stdout: HC_DONE });
	for (const name of ["a", "b"]) {
		const child = childOf(await h.call({ ...startParams, name }));
		writeSession(child.sessionDir, [user("x"), assistant(`reply of ${name}`, "stop")]);
	}
	await until(() => h.waits().length >= 2);
	h.hosts.open(gates.a);
	await sleep(300);
	h.hosts.open(gates.b);
	await sleep(700);
	assert.equal(h.sent.length, 0, "a second after the first child settled the window is still open");
	await until(() => h.sent.length === 1, 30_000);
	assert.match(h.sent[0].message.content, /complete: a \(id [\w-]+, round \d+\)/);
	assert.match(h.sent[0].message.content, /complete: b \(id [\w-]+, round \d+\)/);
});

test("stop aborts the monitor: its wait command is killed and nothing is delivered", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("x"), assistant("finished, but the host has not said so", "stop")]);
	await until(() => h.waitPids().length === 1);
	const [pid] = h.waitPids();
	assert.ok(alive(pid));
	await h.call({ action: "stop", name: "review" });
	await until(() => !alive(pid), 30_000);
	h.hosts.open(gate);
	await sleep(400);
	assert.equal(h.sent.length, 0);
	assert.equal(h.waits().length, 1, "no new wait after the stop");
});

test("stop between two host waits does not crash the monitor's pause", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	await h.call({ action: "stop", name: "review" });
	const waits = h.waits().length;
	await sleep(300);
	assert.equal(h.waits().length, waits);
	assert.equal(h.sent.length, 0);
});

test("a wait that timed out says the child is working, so an error in its file is not judged yet", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_TIMEOUT });
	const child = childOf(await h.call(startParams));
	// Pi is retrying a provider error: the file ends in the error, but the child is still working.
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	await until(() => h.waits().length >= 4);
	assert.equal(h.sent.length, 0);
});

test("ending the session for good aborts every monitor, outlive ones too, and drops a batch not yet sent", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	const gate = h.hosts.gate("keeper");
	h.hosts.respond("hc wait|keeper", { gate, stdout: HC_DONE });
	const keeper = childOf(await h.call({ ...startParams, name: "keeper", outlive: true }));
	await h.call({ ...startParams, name: "other" });
	writeSession(keeper.sessionDir, [user("x"), assistant("finished", "stop")]);
	await until(() => h.waits().length >= 2);
	h.hosts.open(gate);
	await untilSettled(h, "keeper");
	const pids = h.waitPids();
	await h.shutdown("quit");
	for (const pid of pids) await until(() => !alive(pid), 30_000);
	await sleep(2000);
	assert.equal(h.sent.length, 0, "the queued report of the outlive child died with the session");
});

test("reading a settled result takes it off the delivery queue", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("x"), assistant("read first", "stop")]);
	h.hosts.open(gate);
	await untilSettled(h);
	const read = await h.call({ action: "result", name: "review" });
	assert.match(read.content[0].text, /^complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nread first/);
	await sleep(2000);
	assert.equal(h.sent.length, 0, "the parent already has it");
});

test("a host that keeps failing makes the child failed, after a few tries", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait", { code: 1, stderr: "no such terminal\n" });
	await h.call(startParams);
	await until(() => h.sent.length === 1);
	assert.equal(h.waits().length, 3);
	assert.match(h.sent[0].message.content, new RegExp(`^${intro.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n\nfailed: review \\(id [\\w-]+, round 0\\): lost contact with the host \\(hc wait failed: no such terminal\\)`));
	assert.equal(h.sent[0].message.details.results[0].verdict.status, "failed");
});

test("a host error that clears up is not a failure", async (t) => {
	const h = harness(t, "app");
	const busy = { code: 1, stderr: "busy" };
	h.hosts.respond("hc wait|review", [busy, busy, { stdout: HC_DONE }, busy, { stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 6);
	assert.equal(h.sent.length, 0, "errors with a good answer between them never add up to lost contact");
	writeSession(child.sessionDir, [user("x"), assistant("recovered", "stop")]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nrecovered/);
});

test("a working answer between host errors breaks the run, so the child is not lost", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 40, batchMs: 100 } });
	const busy = { code: 1, stderr: "busy" };
	h.hosts.respond("hc wait|review", [busy, busy, { stdout: HC_TIMEOUT }, busy, busy, { stdout: HC_TIMEOUT }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 7);
	await sleep(300);
	assert.equal(h.sent.length, 0, "two errors, a working answer, and two more errors are not three in a row");
});

test("a failing host is not asked again at once", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 1500 } });
	const busy = { code: 1, stderr: "busy" };
	h.hosts.respond("hc wait|review", [busy, busy, { stdout: HC_TIMEOUT }]);
	await h.call(startParams);
	await until(() => h.waits().length >= 3, 60_000);
	const times = h.waitTimes();
	// Each wait starts at least one cycle after the one before it, so the third is three seconds behind the first, less some start-up time.
	assert.ok(times[2] - times[0] >= 2200, `${times[2] - times[0]} ms from the first wait to the third`);
});

test("a host error does not hide a result the session file already holds", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { code: 1, stderr: "terminal gone" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("it did finish", "stop")]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nit did finish/);
});

test("list and result show that a blocked child needs a person, and what the host said", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: '{"ended":true,"reason":"status","status":"blocked"}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	const read = await h.call({ action: "result", name: "review" });
	assert.match(read.content[0].text, /^pending: review \(id [\w-]+, round \d+\) is blocked and needs a person\. Host said: reason status, status blocked\./);
	assert.match((await h.call({ action: "list" })).content[0].text, /pending, .*host said: reason status, status blocked/);
});

test("the monitor starts only after the child is up: a failed start leaves none behind", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { code: 1, stderr: "name taken" });
	await assert.rejects(h.call(startParams), /hc run failed/);
	await sleep(200);
	assert.deepEqual(h.waits(), []);
});

test("a host note goes away when the child is working again", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", [{ stdout: '{"ended":true,"reason":"status","status":"blocked"}' }, { stdout: HC_TIMEOUT }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 3);
	assert.equal((await h.call({ action: "result", name: "review" })).content[0].text, `pending: ${labelOf(child)} is still working. Its result arrives as a subagent-result message; do not poll.`);
});

test("after a read, the host saying the child stopped triggers no second report", async (t) => {
	const h = harness(t, "app");
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("x"), assistant("read first", "stop")]);
	await until(() => h.waitPids().length === 1);
	await h.call({ action: "result", name: "review" });
	h.hosts.open(gate);
	await until(() => h.waits().length >= 2);
	await sleep(400);
	assert.equal(h.sent.length, 0);
});

test("a steer while the previous result waits in the batch window drops that report, and the new round's result is the one sent", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 800 } });
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop")]);
	h.hosts.open(first);
	await until(() => h.waits().length >= 1);
	await sleep(300);
	await h.call({ action: "steer", name: "review", message: "more" });
	await sleep(1200);
	assert.equal(h.sent.length, 0, "the old round's report is not sent as if it answered the steer");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.status, listed.round, listed.delivered], ["pending", 1, false]);

	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	h.hosts.open(second);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /second reply/);
	assert.doesNotMatch(h.sent[0].message.content, /first reply/);
});

test("children in one message split the size limit between them", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 800 } });
	const gates = { a: h.hosts.gate("a"), b: h.hosts.gate("b") };
	for (const [name, gate] of Object.entries(gates)) h.hosts.respond(`hc wait|${name}`, { gate, stdout: HC_DONE });
	for (const name of ["a", "b"]) {
		const child = childOf(await h.call({ ...startParams, name }));
		writeSession(child.sessionDir, [user("x"), assistant("line\n".repeat(1500), "stop")]);
	}
	h.hosts.open(gates.a);
	h.hosts.open(gates.b);
	await until(() => h.sent.length === 1);
	const shown = [...h.sent[0].message.content.matchAll(/\[Output truncated: showing (\d+) of 1500 lines/g)].map((match) => Number(match[1]));
	assert.equal(shown.length, 2, "both replies are cut");
	// Each reply gets half of the 2000 lines, less its own fence, the notice, and the report's intro and separator.
	for (const lines of shown) assert.ok(lines <= 1000 && lines >= 990, `${lines} lines`);
	assert.ok(h.sent[0].message.content.split("\n").length <= DEFAULT_MAX_LINES, "and the whole report fits");
});

test("children in one message split the byte limit too, with the intro and the separators counted", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 800 } });
	const names = ["a", "b", "c"];
	const gates = Object.fromEntries(names.map((name) => [name, h.hosts.gate(name)]));
	for (const name of names) h.hosts.respond(`hc wait|${name}`, { gate: gates[name], stdout: HC_DONE });
	for (const name of names) {
		const child = childOf(await h.call({ ...startParams, name }));
		writeSession(child.sessionDir, [user("x"), assistant(`${"x".repeat(199)}\n`.repeat(1000), "stop")]);
	}
	for (const gate of Object.values(gates)) h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	const { content } = h.sent[0].message;
	assert.equal((content.match(/\[Output truncated/g) ?? []).length, 3, "every reply is cut");
	assert.ok(Buffer.byteLength(content) <= DEFAULT_MAX_BYTES, `${Buffer.byteLength(content)} bytes`);
	assert.ok(Buffer.byteLength(content) > DEFAULT_MAX_BYTES - 2000, "and the replies still fill what they may");
});

test("children that settle together go out in messages of six at most, each within Pi's limits", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	const names = Array.from({ length: 8 }, (_, index) => `c${index}`);
	const gates = Object.fromEntries(names.map((name) => [name, h.hosts.gate(name)]));
	for (const name of names) h.hosts.respond(`hc wait|${name}`, { gate: gates[name], stdout: HC_DONE });
	for (const name of names) {
		const child = childOf(await h.call({ ...startParams, name, outlive: true }));
		writeSession(child.sessionDir, [user("x"), assistant(`${"y".repeat(99)}\n`.repeat(900), "stop")]);
	}
	for (const gate of Object.values(gates)) h.hosts.open(gate);

	await until(() => h.sent.length === 2);

	assert.deepEqual(h.sent.map((sent) => sent.message.details.results.length), [6, 2]);
	for (const { message } of h.sent) {
		assert.ok(Buffer.byteLength(message.content) <= DEFAULT_MAX_BYTES, `${Buffer.byteLength(message.content)} bytes`);
		assert.ok(message.content.split("\n").length <= DEFAULT_MAX_LINES, `${message.content.split("\n").length} lines`);
		assert.equal((message.content.match(/\[Output truncated/g) ?? []).length, message.details.results.length, "every reply in it is cut to its share");
	}
	await sleep(300);
	assert.equal(h.sent.length, 2, "and every child is in exactly one of them");
	assert.deepEqual(h.sent.flatMap((sent) => sent.message.details.results.map((result) => result.child.name)).sort(), names);
});

test("six children with the largest steering and failures a message can hold still fit Pi's limits, in whatever characters", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1500 } });
	const names = Array.from({ length: 6 }, (_, index) => `c${index}`);
	const gates = Object.fromEntries(names.map((name) => [name, h.hosts.gate(name)]));
	for (const name of names) h.hosts.respond(`hc wait|${name}`, { gate: gates[name], stdout: HC_DONE });
	for (const name of names) {
		const child = childOf(await h.call({ ...startParams, name, outlive: true }));
		// Ten steering messages of four-byte characters, and a failure with an error text of the same.
		const typed = Array.from({ length: 10 }, (_, index) => [user(`<hc from="t1w">${"\u{1F600}".repeat(600)} ${index}</hc>`), assistant(`reply ${index}`, "stop")]).flat();
		writeSession(child.sessionDir, [user("x"), assistant("first", "stop"), ...typed, assistant(undefined, "aborted", { errorMessage: "\u{1F600}\n".repeat(900) })]);
	}
	for (const gate of Object.values(gates)) h.hosts.open(gate);

	await until(() => h.sent.length === 1);

	const { content } = h.sent[0].message;
	assert.equal(h.sent[0].message.details.results.length, 6);
	assert.ok(Buffer.byteLength(content) <= DEFAULT_MAX_BYTES, `${Buffer.byteLength(content)} bytes`);
	assert.ok(content.split("\n").length <= DEFAULT_MAX_LINES, `${content.split("\n").length} lines`);
	assert.equal((content.match(/Messages sent to the child after its task \(10\)/g) ?? []).length, 6, "each child's steering is in it");
});

test("a reply from before a steer is not the new round's result", async (t) => {
	const h = harness(t, "app");
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.waits().length === 2);

	// The host says the child stopped, but its file still ends with the old reply: it has not taken the steer in yet.
	h.hosts.open(second);
	await until(() => h.waits().length >= 4);
	assert.equal(h.sent.length, 1, "the old reply is not delivered again");

	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	await until(() => h.sent.length === 2);
	assert.match(h.sent[1].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nsecond reply/);
});

test("a result still queued when its child is stopped is not sent", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 800 } });
	const { child, gate } = await startGated(h);
	writeSession(child.sessionDir, [user("x"), assistant("queued", "stop")]);
	h.hosts.open(gate);
	await sleep(300);
	await h.call({ action: "stop", name: "review" });
	await sleep(1000);
	assert.equal(h.sent.length, 0);
});

test("after its result is out, host errors do not end the watch for the child's exit", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20, batchMs: 100 } });
	const first = h.hosts.gate("first");
	const down = { code: 1, stderr: "the core is restarting\n" };
	// The result goes out, the host fails three times in a row, and then the child's program ends.
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, down, down, down, { stdout: hcExited(0) }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("reported", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);

	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	assert.ok(h.calls().some((call) => call[1] === "rm"), "its record is removed");
	assert.equal(h.sent.length, 1, "and the result is not sent again");
});

test("a host that keeps failing after the result is out is asked again, less and less often, and never gives up", async (t) => {
	const h = harness(t, "app", { timing: { cycleMs: 20, batchMs: 100 } });
	const first = h.hosts.gate("first");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { code: 1, stderr: "the core is restarting\n" }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("reported", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await until(() => h.waits().length >= 6, 60_000);
	const times = h.waitTimes();
	// The pauses after the failures are 1, 3, 12 and 48 cycles: 1.28 seconds from the first failure to the sixth wait.
	assert.ok(times[5] - times[1] >= 1200, `${times[5] - times[1]} ms from the first failure to the sixth wait`);
});
