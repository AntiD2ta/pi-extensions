import assert from "node:assert/strict";
import fs, { rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { envelope } from "../acceptance.ts";
import { CHILD_ENTRY } from "../children.ts";
import { type Guard, guardFile, processStart, readGuard, writeGuard } from "../guardian.ts";
import { childOf, converse, fenced, HC_DONE, type Harness, harness, hcExited, hostNameOf, intro, labelOf, newSession, type Runtime, type Sent, startParams, untilGuarded, untilSettled, untilUnguarded, wideProfile, withoutNode } from "./harness.ts";
import { alive, anotherPi, assistant, bounded, fakeParent, goneParent, runScript, setEnv, toolUse, until, user, writeSession, zombie } from "./support.ts";

const stopCalls = (host: "app" | "tui", hostName: string) =>
	host === "app"
		? [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]
		: [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-review"]];

for (const host of ["app", "tui"] as const) {
	test(`${host}: a reload leaves the children running, and the next session start adopts them and watches them again`, async (t) => {
		const h = harness(t, host);
		await h.start("startup");
		const child = childOf(await h.call(startParams));
		await until(() => h.waits().length === 1);
		const [oldWait] = h.waitPids();
		const before = h.calls();

		await h.shutdown("reload");

		assert.deepEqual(h.calls(), before, "a reload sends the children no cleanup command");
		await until(() => !alive(oldWait));

		const next = h.load();
		await next.start("reload");

		const probe = host === "app" ? ["hc", "get", "t-review", "--json"] : ["herdr", "agent", "get", child.hostName];
		assert.deepEqual(h.probes(), [probe], "the host is asked whether the child is still there");
		await until(() => h.waits().length === 2);
		const [listed] = (await next.call({ action: "list" })).details.children ?? [];
		assert.deepEqual([listed.name, listed.status, listed.host], ["review", "pending", host]);
		await next.call({ action: "steer", name: "review", message: "more" });
		const steer = envelope("steer", "more", 1);
		assert.deepEqual(h.calls().at(-1), host === "app" ? ["hc", "send", "t-review", steer] : ["herdr", "agent", "prompt", child.hostName, steer]);
		await untilGuarded(h, child.hostName);
	});
}

test("a child that is still working after a reload is delivered once, when it finishes", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	const second = h.hosts.gate("second");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { gate: second, stdout: HC_DONE }]);
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length === 1);
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	await until(() => h.waits().length === 2);

	// Whatever settles is sent when the parent's run does, once, and nothing waits on a window.
	await next.startRun();
	writeSession(child.sessionDir, [user("x"), assistant("finished later", "stop")]);
	h.hosts.open(second);
	await untilSettled(next);
	await next.endRun();
	assert.equal(next.sent.length, 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "finished later")}`);
	assert.equal(h.sent.length, 0);
});

test("a result that settled while no monitor ran is delivered once after the reload", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	writeSession(child.sessionDir, [user("x"), assistant("finished in the gap", "stop")]);

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await next.endRun();
	assert.equal(next.sent.length, 1, "once");
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "finished in the gap")}`);
	assert.deepEqual(next.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.sent.length, 0, "the old runtime sent nothing");

	// The report landed, so another reload does not send it again. The child is still watched, for its end.
	await next.shutdown("reload");
	const waits = h.waits().length;
	const third = h.load();
	await third.startRun();
	await third.start("reload");
	await until(() => h.waits().length > waits);
	await third.endRun();
	assert.equal(third.sent.length, 0);
	const [listed] = (await third.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.status, listed.delivered], ["complete", true]);
});

test("a failure that happened in the gap is delivered after the reload too", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "aborted", { errorMessage: "stopped by the user" })]);
	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: child turn was aborted\n${fenced("review", "stopped by the user")}\nSession file: ${file}`);
});

test("a result still waiting in the batch window when the session reloads is not lost", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const gate = h.hosts.gate("review");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("almost sent", "stop")]);
	// The parent is in a run, so the result waits, however long the window is.
	await h.startRun();
	h.hosts.open(gate);
	await untilSettled(h);
	await h.shutdown("reload");
	await h.endRun();
	assert.equal(h.sent.length, 0, "the old runtime does not send after it is gone");

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.match(next.sent[0].message.content, /almost sent/);
});

test("a report that was sent but never landed, because Escape cleared Pi's queue, is sent again once after a reload", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	// Escape: the queued message never becomes part of the transcript.
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.delivered, false, "a queued report is not a delivered one");
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, h.sent[0].message.content);

	// This time it lands, so a later reload leaves it alone.
	await next.shutdown("reload");
	const third = h.load();
	await third.startRun();
	await third.start("reload");
	await third.endRun();
	assert.equal(third.sent.length, 0);
});

test("a report that landed in the transcript is not sent again after a resume, even if the child's record never heard of it", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	// The message lands in the transcript, but the extension never hears of it, as when Pi dies in between.
	h.session.entries.push({ type: "custom_message", id: "m1", customType: "subagent-result", content: h.sent[0].message.content, display: true, details: h.sent[0].message.details });
	await h.shutdown("resume");

	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();
	assert.equal(next.sent.length, 0);
	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.delivered, true);
});

test("a child whose record says delivered, though the message never reached the transcript, is sent again once", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	// What an extension that took Pi's word that the message ended for its delivery left behind: a record that says
	// delivered, and a transcript without the message, as when Pi died in between.
	h.session.entries.push({ type: "custom", id: "recorded", customType: CHILD_ENTRY, data: { event: "result", child: { ...child, status: "complete", delivered: true } } });
	await h.shutdown("resume");

	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();
	assert.equal(next.sent.length, 1, "once");
	assert.equal(next.sent[0].message.content, h.sent[0].message.content);

	// This time it lands, so a later resume leaves it alone.
	await next.shutdown("resume");
	const third = h.load();
	await third.startRun();
	await third.start("resume");
	await third.endRun();
	assert.equal(third.sent.length, 0);
});

test("a result the parent read counts as delivered after a resume only while the read is in the transcript", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await h.call({ action: "result", name: "review" });
	await h.shutdown("resume");

	const kept = h.load();
	await kept.startRun();
	await kept.start("resume");
	await kept.endRun();
	assert.equal(kept.sent.length, 0, "the read is in the transcript, so there is nothing to send");
	await kept.shutdown("resume");

	// The record says delivered, but the read never reached the transcript, as when Pi died between the two.
	const trimmed = newSession("session-1");
	trimmed.entries.push(...h.session.entries.filter((entry) => entry.type !== "message"));
	const lost = h.load({ session: trimmed });
	await lost.start("resume");
	await until(() => lost.sent.length === 1);
	assert.match(lost.sent[0].message.content, /the reply/);
});

test("a read that never reached the transcript is no delivery: the report is sent again after a resume, though the child was retired in between", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const exit = h.hosts.gate("exit");
	h.hosts.respond("hc wait|review", { gate: exit, stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	h.holdResults = true;
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /the reply/);
	// The child's program ends, and it is retired and removed. Pi dies before it writes the read to the transcript.
	h.hosts.open(exit);
	await until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");

	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "the reply")}`);
});

/** The child is stopped: retired because its program ended, or its terminal went. */
const untilStopped = (h: { call: (params: Record<string, unknown>) => Promise<{ details: { children?: Array<{ status: string }> } }> }) =>
	until(async () => (await h.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");

test("a report of a child that was retired and removed, whose message never reached the transcript, is sent again once after a resume, and the host is not asked", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	await untilStopped(h);
	// Pi tells the extension the message ended, and dies before it writes the message to the session.
	h.endMessage();
	await h.shutdown("resume");
	const asked = h.hosts.calls().length;

	const next = h.load();
	await next.start("resume");
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "the reply")}`);
	assert.equal(next.sent[0].message.content, h.sent[0].message.content);
	assert.equal(h.hosts.calls().length, asked, "the child is stopped and removed, so the host is not asked about it");
	// This time it lands, so a later resume leaves it alone.
	await next.shutdown("resume");
	const third = h.load();
	await third.startRun();
	await third.start("resume");
	await third.endRun();
	assert.equal(third.sent.length, 0);
});

test("a failure only the host knew, a child gone without a result, is sent again after such a crash with the host's words, which no session file holds", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { code: 3, stderr: "no such terminal\n" });
	h.hosts.respond("hc get", { code: 3, stderr: "terminal t-review is gone" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: .*: gone \(terminal t-review is gone\)/);
	await untilStopped(h);
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, h.sent[0].message.content);
	assert.match(next.sent[0].message.content, new RegExp(`failed: ${labelOf(child).replaceAll("(", "\\(").replaceAll(")", "\\)")}: gone \\(terminal t-review is gone\\)`));
});

test("a stop takes back a report that is not sent yet, for good, even after a resume", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	// The parent is in a run, so the report waits, however long the window is.
	await h.startRun();
	const { sessionDir } = childOf(await h.call(startParams));
	writeSession(sessionDir, [user("x"), assistant("the reply", "stop")]);
	await untilSettled(h);
	await h.call({ action: "stop", name: "review" });
	await h.shutdown("resume");

	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();

	assert.equal(h.sent.length + next.sent.length, 0, "the parent asked for the end, so it does not get the report");
	assert.equal(childOf(await next.call({ action: "result", name: "review" })).status, "stopped");
});

test("a stop cannot take back a report that was sent, so one that never landed is sent again after a resume", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	await h.call({ action: "stop", name: "review" });
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");
	await until(() => next.sent.length === 1);

	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "the reply")}`);
});

test("a report of an earlier round is not sent again after a resume once a steer has started the next", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", [{ stdout: HC_DONE }, { sleepMs: 600_000 }]);
	const { sessionDir } = childOf(await h.call(startParams));
	writeSession(sessionDir, [user("x"), assistant("first reply", "stop")]);
	await until(() => h.sent.length === 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.shutdown("resume");

	const next = h.load();
	await next.startRun();
	await next.start("resume");
	await next.endRun();

	assert.equal(next.sent.length, 0, "round 1 is not answered yet, and round 0's report is not its answer");
});

test("children adopted together are delivered in one message", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const names = ["a", "b"];
	const dirs = [];
	for (const name of names) dirs.push(childOf(await h.call({ ...startParams, name })).sessionDir);
	await h.shutdown("reload");
	dirs.forEach((dir, index) => writeSession(dir, [user("x"), assistant(`reply of ${names[index]}`, "stop")]));
	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.deepEqual(next.sent[0].message.details.results.map((result) => result.child.name).sort(), ["a", "b"]);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: quitting still cleans up the non-outlive children`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		await h.call({ ...startParams, name: "keeper", outlive: true });
		const before = h.calls().length;

		await h.shutdown("quit");

		const after = h.calls().slice(before);
		assert.deepEqual(after, stopCalls(host, child.hostName), "the non-outlive child is ended and the outlive one is left");
		await untilUnguarded(h);
		const listed = (await h.call({ action: "list", all: true })).details.children?.map((entry) => [entry.name, entry.status]);
		assert.deepEqual(listed, [["keeper", "pending"], ["review", "stopped"]]);
	});
}

test("a quit session comes back stopped on resume, with nothing to adopt", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("done before the quit", "stop")]);
	await h.shutdown("quit");
	const probes = h.probes().length;

	const resumed = h.load();
	await resumed.start("resume");

	assert.equal(h.probes().length, probes, "a stopped child needs no probe");
	const [listed] = (await resumed.call({ action: "list", all: true })).details.children ?? [];
	assert.deepEqual([listed.name, listed.status], ["review", "stopped"]);
	assert.match((await resumed.call({ action: "result", name: "review" })).content[0].text, /done before the quit/);
});

test("resuming a session restores its children from the entries and watches them", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.call({ action: "steer", name: "review", message: "more" });
	// The user switches to another session, then resumes the first one.
	await h.shutdown("resume");
	const other = h.load({ session: newSession("session-2") });
	await other.start("resume");
	assert.equal((await other.call({ action: "list" })).content[0].text, "No subagents started in this session.", "the other session knows no children");
	await other.shutdown("resume");

	const waits = h.waits().length;
	const resumed = h.load();
	await resumed.start("resume");

	await until(() => h.waits().length > waits);
	const [listed] = (await resumed.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.name, listed.status, listed.steered, listed.round], ["review", "pending", 1, 1]);
	assert.equal(childOf(await resumed.call({ action: "steer", name: "review", message: "again" })).round, 2);
});

test("a fork does not adopt the children of the session it was forked from, now or when it is resumed later", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("new");
	// Pi copies the source session's entries into the fork, under a new session id.
	const fork = newSession("session-fork");
	fork.entries.push(...(JSON.parse(JSON.stringify(h.session.entries)) as typeof h.session.entries));
	const before = h.calls().length;
	const probes = h.probes().length;

	const forked = h.load({ session: fork });
	await forked.start("fork");
	assert.equal((await forked.call({ action: "list", all: true })).content[0].text, "No subagents started in this session.");
	await forked.shutdown("new");
	const resumed = h.load({ session: fork });
	await resumed.start("resume");

	assert.equal((await resumed.call({ action: "list", all: true })).content[0].text, "No subagents started in this session.");
	assert.equal(h.probes().length, probes, "the fork never asked the host about the source's child");
	assert.deepEqual(h.calls().slice(before), [], "and it never acted on it either");
	// The source session still has its child.
	const source = h.load({ session: h.session });
	await source.start("resume");
	assert.match((await source.call({ action: "list" })).content[0].text, /^- review: pending/);
});

test("switching to another session keeps the children running, and a later quit ends them", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;

	await h.shutdown("new");
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");

	assert.equal(h.calls().length, before, "the switch ended nothing");
	await untilGuarded(h, child.hostName);

	await other.shutdown("quit");
	assert.deepEqual(h.calls().slice(before), stopCalls("app", child.hostName));
	await untilUnguarded(h);
});

test("a second session guards its children without dropping the first one's guard", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = childOf(await h.call(startParams));
	await h.shutdown("new");
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	const second = childOf(await other.call({ ...startParams, name: "second" }));
	await until(() => h.guardians(first.hostName).length === 1 && h.guardians(second.hostName).length === 1);
});

test("a quit ends another session's children even when their guardian has died, because the guard file holds them", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = childOf(await h.call(startParams));
	await until(() => h.guardians(first.hostName).length === 1);
	await h.shutdown("new");
	for (const pid of h.guardians(first.hostName)) process.kill(pid, "SIGKILL");
	await until(() => h.guardians(first.hostName).length === 0);
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	await other.call({ ...startParams, name: "second" });
	const before = h.calls().length;

	await other.shutdown("quit");

	assert.deepEqual(h.calls().slice(before).map((call) => call.join(" ")).sort(), ["hc kill t-review", "hc kill t-second", "hc rm t-review", "hc rm t-second"]);
	await untilUnguarded(h);
});

test("a reload keeps the same guardian for a child, and adding a child adds a guardian of its own", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = childOf(await h.call(startParams));
	await until(() => h.guardians(first.hostName).length === 1);
	const [guardian] = h.guardians(first.hostName);
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	const second = childOf(await next.call({ ...startParams, name: "second" }));

	assert.deepEqual(h.guardians(first.hostName), [guardian], "the same guardian, not a second one");
	await until(() => h.guardians(second.hostName).length === 1);
	await next.shutdown("quit");
	await untilUnguarded(h);
});

test("a guardian that died is replaced when its child is adopted again", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await until(() => h.guardians(child.hostName).length === 1);
	const [old] = h.guardians(child.hostName);
	await h.shutdown("reload");
	process.kill(old, "SIGKILL");
	await until(() => h.guardians(child.hostName).length === 0);

	const next = h.load();
	await next.start("reload");

	await until(() => h.guardians(child.hostName).length === 1);
	assert.notEqual(h.guardians(child.hostName)[0], old, "a new guardian");
});

test("a guard that another Pi process owns is left alone by a quit: its guardian still ends that Pi's child once that Pi is gone", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	// A child of a Pi that is still running: that process's guardian is its only business.
	const other = await anotherPi(t, { host: "app", name: "ghost", hostName: "ghost-aaaaaa", address: "t-ghost" }, 50);
	const before = h.calls().length;

	await h.shutdown("quit");

	assert.deepEqual(h.calls().slice(before).map((call) => call.join(" ")), ["hc kill t-review", "hc rm t-review"], "only this process's child");
	other.kill();
	await until(() => h.calls().length === before + 4);
	assert.deepEqual(h.calls().slice(before + 2).map((call) => call.join(" ")), ["hc kill t-ghost", "hc rm t-ghost"], "and the other Pi's child is ended by its own guardian");
});

test("TUI: a child's workspace comes back with it after a reload, whichever workspace the Pi that adopts it runs in", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	setEnv(t, { HERDR_WORKSPACE_ID: "w2" });

	const next = h.load();
	await next.start("reload");

	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.workspaceId, "w1");
});

test("whatever happened to a child, a reload brings back what list showed, read from entries that went through JSON", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.call({ action: "steer", name: "review", message: "more" });
	writeSession(child.sessionDir, [user("x"), assistant("first", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	const shape = (children: Array<Record<string, unknown>> | undefined) => children?.map((entry) => [entry.name, entry.hostName, entry.status, entry.steered, entry.round, entry.delivered]);
	const shown = shape((await h.call({ action: "list" })).details.children as unknown as Array<Record<string, unknown>>);
	// Round-trip through JSON, as a resume reads the session file from disk.
	const reread = newSession("session-1");
	reread.entries.push(...(JSON.parse(JSON.stringify(h.session.entries)) as typeof h.session.entries));
	await h.shutdown("resume");

	const resumed = h.load({ session: reread });
	await resumed.start("resume");

	assert.deepEqual(shape((await resumed.call({ action: "list" })).details.children as unknown as Array<Record<string, unknown>>), shown);
});

test("the host's words about a child are not carried over a reload", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", [{ stdout: '{"ended":true,"reason":"status","status":"blocked"}' }, { sleepMs: 600_000 }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	assert.match((await h.call({ action: "list" })).content[0].text, /host said: reason status, status blocked/, "the note is there before the reload");
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");

	assert.doesNotMatch((await next.call({ action: "list" })).content[0].text, /host said/);
});

test("a steer sent before a reload is still told from a human's message after it", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.call({ action: "steer", name: "review", message: "also check y" });
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	writeSession(child.sessionDir, [
		user(envelope("task", "task")),
		assistant("first", "stop"),
		user(envelope("steer", "also check y", 1)),
		assistant("second", "stop"),
		user("a person typed this"),
		assistant("final", "stop"),
	]);
	const result = await next.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check y", round: 1 },
		{ source: "human", text: "a person typed this" },
	]);
});

test("a name the adopted children hold is still taken", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	await assert.rejects(next.call(startParams), /"review" is already running/);
});

test("children recorded for another host are left alone", async (t) => {
	const h = harness(t, "tui");
	h.session.entries.push({
		type: "custom",
		customType: CHILD_ENTRY,
		data: {
			event: "start",
			child: { host: "app", name: "review", hostName: "review-1a2b3c", session: "session-1", address: "t-review", cwd: "/x", sessionDir: "/y", outlive: false, tools: [], status: "pending", steers: [], round: 0, delivered: false },
		},
	});
	await h.start("resume");
	assert.deepEqual(h.probes(), []);
	assert.deepEqual(h.waits(), []);
	assert.equal((await h.call({ action: "list" })).content[0].text, "No subagents started in this session.");
});

test("a record written before the current fields is left alone: the host is not asked about it and nothing is recorded", async (t) => {
	const h = harness(t, "app");
	// No host name and no owning session: nothing shipped with such records, so they are not migrated.
	h.session.entries.push({
		type: "custom",
		customType: CHILD_ENTRY,
		data: {
			event: "start",
			child: { host: "app", name: "review", address: "t-review", cwd: "/x", sessionDir: "/y", outlive: false, tools: [], status: "pending", steers: [], round: 0, delivered: false },
		},
	});
	const entries = h.session.entries.length;
	await h.start("resume");
	assert.deepEqual(h.hosts.calls(), [], "no probe, no wait, no cleanup");
	assert.equal(h.session.entries.length, entries, "and no entry");
	assert.deepEqual(h.guardians(), []);
	assert.equal((await h.call({ action: "list", all: true })).content[0].text, "No subagents started in this session.");
});

test("entries that are not child records are ignored on restore", async (t) => {
	const h = harness(t, "app");
	h.session.entries.push(
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "custom", customType: "something-else", data: { child: { name: "x" } } },
		{ type: "custom", customType: CHILD_ENTRY, data: { event: "start", child: { name: "broken" } } },
		{ type: "custom", customType: CHILD_ENTRY },
	);
	await h.start("resume");
	assert.equal((await h.call({ action: "list" })).content[0].text, "No subagents started in this session.");
	assert.deepEqual(h.probes(), []);
});

test("a steered child is watched again after a reload, because its new round is not delivered", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { stdout: '{"ended":false,"reason":"timeout"}' }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("first reply", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.shutdown("reload");
	const waits = h.waits().length;
	const next = h.load();
	await next.start("reload");
	await until(() => h.waits().length > waits);
});

/** Rewrite the guard of a child as another Pi would have, with `extra` in place of what it held. A guardian that the guard no longer names stands down. */
function handOver(hostName: string, extra: Partial<Guard>) {
	const file = guardFile(hostName);
	const held = readGuard(file);
	if (!held) throw new Error("the child has no guard");
	writeGuard(file, { ...held, ...extra });
}

const ownerOf = (pid: number) => ({ pid, start: processStart(pid) });

/** What the guard of a child can say of who answers for it, once another Pi owns it. */
type Left = "other" | "pending" | "gave up" | "orphaned" | "unknown";

/** Make the guard of the child say `left`, with a Pi that lives and one that is gone standing in for the others. */
async function leave(t: TestContext, hostName: string, left: Left) {
	const live = fakeParent(t);
	const dead = await goneParent(t);
	const serving = { id: "other", pid: live.pid, start: processStart(live.pid) };
	const gone = { id: "other", pid: dead.pid };
	const gaveUp = { at: Date.parse("2026-01-02T03:04:05Z"), warnings: ["hc rm failed: the terminal is still running"] };
	handOver(hostName, {
		other: { owner: ownerOf(live.pid), guardian: serving },
		pending: { owner: ownerOf(dead.pid), guardian: serving },
		"gave up": { owner: ownerOf(dead.pid), guardian: gone, gaveUp },
		orphaned: { owner: ownerOf(dead.pid), guardian: gone },
		unknown: { owner: ownerOf(dead.pid), guardian: { id: "other", pid: live.pid } },
	}[left]);
}

/** What the person is told of each way a child can be left to someone else, in the row `list` shows for it. */
const noted: Record<Left, RegExp> = {
	other: /\[owned by another Pi \(pid \d+\)\]/,
	pending: /\[owner exited; cleanup pending\]/,
	"gave up": /\[cleanup unconfirmed; manual removal required: hc kill t-review, then hc rm t-review\]/,
	orphaned: /\[cleanup unconfirmed; manual removal required: hc kill t-review, then hc rm t-review\]/,
	unknown: /\[owner exited; whether its guardian is cleaning up cannot be told\]/,
};

/** The row of the child `review` that `list` shows, which is the first. */
const rowOf = async (runtime: Pick<Runtime, "call">, all = false) => (await runtime.call({ action: "list", all })).content[0].text.split("\n")[0];

/** The messages that carry a child's report, not the one about stranded children. */
const reports = (runtime: { sent: Sent[] }) => runtime.sent.filter((sent) => sent.message.details.results.length > 0);

/** The calls that end a child or tell it something: what a Pi that leaves a child alone never makes. */
const touching = (h: Harness) => h.calls().filter((call) => ["kill", "rm", "send"].includes(call[1]) || call.slice(1, 3).join(" ") === "agent prompt");

for (const left of ["other", "pending", "gave up", "orphaned", "unknown"] as const) {
	test(`a Pi that resumes a session whose child is left to someone else (${left}) says so, and leaves the child alone: it does not steer it, stop it, or end it at quit`, async (t) => {
		const h = harness(t, "app");
		await h.start();
		const child = childOf(await h.call(startParams));
		await h.shutdown("resume");
		await leave(t, child.hostName, left);
		// The guardian the first runtime started finds another one in the guard, and stands down.
		await untilUnguarded(h, child.hostName);
		const before = h.hosts.calls().length;

		const next = h.load();
		await next.start("resume");

		const row = await rowOf(next);
		assert.match(row, /^- review: pending, App terminal t-review, tools: read,grep,find,ls \[/, "the note comes after the tools");
		assert.match(row, noted[left]);
		const [listed] = (await next.call({ action: "list" })).details.children ?? [];
		assert.match(listed.elsewhere ?? "", /\w/, "the details say it too");
		await assert.rejects(next.call({ action: "steer", name: "review", message: "more" }), /"review" is not this Pi's to steer/);
		await assert.rejects(next.call({ action: "stop", name: "review" }), /"review" is not this Pi's to stop/);
		await next.shutdown("quit");
		assert.deepEqual(touching(h), [], "no steer, stop or quit cleanup reached the host");
		assert.equal(h.hosts.calls().slice(before).filter((call) => call[1] !== "get").length, 0, "nothing but a look at whether the host still has it");
		assert.deepEqual(h.guardians(child.hostName), [], "no guardian of this Pi was started for it");
	});
}

test("the row of a child left to someone else shows the tools its details show, whole, however long its note is: the note comes after them, and it is what the row's size cuts", async (t) => {
	const h = harness(t, "app");
	// A tool list as long as a profile file can make it, and an address that makes the commands that remove the child long.
	wideProfile(h);
	h.hosts.respond("hc run|review", { stdout: JSON.stringify({ address: `t-${"a".repeat(90)}` }) });
	await h.start();
	const child = childOf(await h.call({ ...startParams, profiles: ["wide"] }));
	await h.shutdown("resume");
	await leave(t, child.hostName, "gave up");

	const next = h.load();
	await next.start("resume");
	const listing = await next.call({ action: "list" });
	const [listed] = listing.details.children ?? [];
	const [row] = listing.content[0].text.split("\n");

	assert.equal(listed.tools.at(-1), "…", "the details cut the list");
	assert.ok(row.includes(`tools: ${listed.tools.join(",")}`), "and the row shows the same names, with the same cut");
	assert.match(row, /\[cleanup unconfirmed; manual removal required: hc kill t-a+…$/, "the note follows, and it is cut where the row is full");
	assert.ok(Buffer.byteLength(row) <= 500, `${Buffer.byteLength(row)} bytes`);
});

test("TUI: a child left to someone else lists the commands that remove it by hand, which are the ones the cleanup runs, and a quit leaves it alone", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	await leave(t, child.hostName, "gave up");
	const before = h.calls().length;

	const next = h.load();
	await next.start("resume");

	const [row] = (await next.call({ action: "list" })).content[0].text.split("\n");
	assert.ok(row.startsWith("- review: pending, Herdr tab w1:t-review, pane w1:p-review, tools: read,grep,find,ls [cleanup unconfirmed; manual removal required: "), row);
	assert.ok(row.includes(`[cleanup unconfirmed; manual removal required: herdr agent send-keys ${child.hostName} ctrl+d, then herdr tab close w1:t-review], outlive: false`), row);
	await assert.rejects(next.call({ action: "steer", name: "review", message: "more" }), /"review" is not this Pi's to steer/);
	await next.shutdown("quit");
	assert.deepEqual(h.calls().slice(before), [], "nothing was sent to the host");
});

test("a Pi that resumes a session whose child another Pi owns asks the host nothing about it: no look, no wait, and no report written", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length === 1);
	await h.shutdown("resume");
	await leave(t, child.hostName, "other");
	const probes = h.probes().length;
	const records = h.session.children().length;

	const next = h.load();
	await next.start("resume");
	// A read of its result gives what its session file says, and writes nothing down about the child.
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	assert.match((await next.call({ action: "result", name: "review" })).content[0].text, /done/);
	await next.shutdown("quit");
	await sleep(300);

	assert.equal(h.probes().length, probes, "the host was not asked whether it has the child");
	assert.equal(h.waits().length, 1, "and nothing watches it but the Pi that owns it");
	assert.equal(h.session.children().length, records, "nothing was recorded for it");
	assert.equal(next.sent.length, 0);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a Pi that takes a child when it resumes guards it before it asks the host anything about it, so that a Pi that comes after it finds the child taken`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		await h.shutdown("resume");
		// Nothing guards the child: its guardian removed it, or the person was told that nothing served it, and the guard went.
		rmSync(guardFile(child.hostName));
		await untilUnguarded(h, child.hostName);
		h.watchGuardians();
		const before = h.hosts.calls().length;

		const next = h.load();
		await bounded(next.start("resume"));

		const probe = h.hosts.calls().findIndex((call, index) => index >= before && (call[1] === "get" || call[2] === "get"));
		assert.ok(probe >= 0, "the host was asked whether it still has the child");
		assert.equal(h.hosts.watched()[probe].length, 1, "a guardian of the child ran when it was");
	});
}

test("a Pi that cannot guard a child it resumes tells the person, and still watches and steers it", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	rmSync(guardFile(child.hostName));
	await untilUnguarded(h, child.hostName);
	withoutNode(t, h);
	const waits = h.waits().length;

	const next = h.load();
	await bounded(next.start("resume"));

	assert.deepEqual(next.notified, [{ message: `subagent "review" (${child.hostName}): its guardian could not be started with node (exit 9)`, type: "warning" }]);
	await until(() => h.waits().length > waits);
	await bounded(next.call({ action: "steer", name: "review", message: "more" }));
	assert.deepEqual(h.guardians(), []);
});

test("a Pi that finds, as it takes a child, that another Pi guarded it an instant before lists the child as that Pi's, and does nothing for it: it asks the host nothing and sends nothing", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	// Another Pi that lives guards the child. This Pi reads the guard just before that, so it first finds none.
	const other = fakeParent(t);
	handOver(child.hostName, { owner: ownerOf(other.pid), guardian: { id: "other", pid: other.pid, start: processStart(other.pid) } });
	const file = guardFile(child.hostName);
	const read = fs.readFileSync;
	let missed = false;
	t.mock.method(fs, "readFileSync", (path: string, ...rest: unknown[]) => {
		if (!missed && path === file) {
			missed = true;
			throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
		}
		return (read as (...args: unknown[]) => unknown)(path, ...rest);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const calls = h.hosts.calls().length;

	const next = h.load();
	await bounded(next.start("resume"));

	assert.ok(missed, "the first look found no guard");
	assert.match(await rowOf(next), new RegExp(`^- review: pending.*\\[owned by another Pi \\(pid ${other.pid}\\)\\]`));
	assert.equal(h.hosts.calls().length, calls, "nothing was asked of the host: no look, no wait");
	assert.equal(next.sent.length, 0);
	await bounded(next.shutdown("quit"));
	assert.equal(h.hosts.calls().length, calls, "and the quit sent it nothing");
});

test("a read of the result of a child whose owner is gone is kept as for any child: when Pi dies before the transcript has the read, the report is sent again", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	await leave(t, child.hostName, "pending");
	const next = h.load();
	await next.start("resume");
	const file = writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	// The read returns, and Pi dies before it writes the result to its transcript. The child's own file is gone by the next resume, so that only what the session kept can make the report.
	next.holdResults = true;
	assert.match((await next.call({ action: "result", name: "review" })).content[0].text, /done/);
	rmSync(file);
	await next.shutdown("resume");

	const third = h.load();
	await third.startRun();
	await bounded(third.start("resume"));
	await third.endRun();

	assert.equal(reports(third).length, 1);
	assert.match(reports(third)[0].message.content, /complete: review[\s\S]*done/);
});

/** The Pi, in a process of its own, that started the child `orphan` of the session `session-a`, and the entries that session holds. */
async function startedElsewhere(t: TestContext) {
	const owner = await runScript(t, "./parent-harness.ts", ["orphan"]);
	const session = newSession("session-a");
	session.entries.push(...(JSON.parse(owner.output().split("\n")[0]) as typeof session.entries));
	return { owner, session, child: session.children()[0][1] };
}

test("two Pis on one session: the one that resumes it while the other lives lists who owns the child and sends nothing, and the owner's guardian still ends the child once the owner is gone", async (t) => {
	const h = harness(t, "app");
	const { owner, session } = await startedElsewhere(t);
	const started = h.calls();
	assert.equal(started.length, 1, "the owner started the child, and nothing else yet");
	await until(() => h.waits().length === 1);

	const second = h.load({ session });
	await bounded(second.start("resume"));

	assert.match((await second.call({ action: "list" })).content[0].text, new RegExp(`^- orphan: pending, App terminal t-orphan, tools: none \\[owned by another Pi \\(pid ${owner.proc.pid}\\)\\], outlive: false`));
	await assert.rejects(second.call({ action: "steer", name: "orphan", message: "more" }), /not this Pi's to steer/);
	await assert.rejects(second.call({ action: "stop", name: "orphan" }), /not this Pi's to stop/);
	await bounded(second.shutdown("quit"));
	assert.deepEqual(h.calls(), started, "the second Pi sent the host nothing, not even at its quit");
	assert.equal(h.probes().length, 0);
	assert.equal(second.sent.length, 0);

	owner.kill();
	await bounded(owner.exited);
	await until(() => h.calls().some((call) => call[1] === "rm"));
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]], "the child ends once, by the guardian its owner started");
});

test("two Pis resuming one session at once: the one that took the child asks the host, and the other lists it as the first's, and does nothing for it: it asks nothing, records nothing and sends nothing", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	// Nobody guards the child, so whichever Pi resumes the session first takes it.
	rmSync(guardFile(child.hostName));
	await untilUnguarded(h, child.hostName);
	const entries = join(h.tmp, "entries.json");
	writeFileSync(entries, JSON.stringify(h.session.entries));
	const probe = h.hosts.gate("probe");
	h.hosts.respond("hc get", { gate: probe });

	const first = h.load();
	const starting = first.start("resume");
	// A failed assertion must not leave the probe held, because the test's cleanup waits for it.
	try {
		await until(() => h.probes().length === 1);
		// The first Pi is asking the host about the child, and another Pi resumes the session now.
		const second = await runScript(t, "./parent-harness.ts", ["-", "resume", entries, h.session.id]);
		const said = JSON.parse(second.output().split("\n")[0]) as { rows: string; recorded: number; sent: number };
		assert.match(said.rows, /^- review: pending, App terminal t-review, tools: read,grep,find,ls \[owned by another Pi \(pid \d+\)\]/);
		assert.deepEqual([said.recorded, said.sent], [0, 0], "it recorded and sent nothing");
		assert.equal(h.probes().length, 1, "and the first Pi is the only one that asked the host");
	} finally {
		h.hosts.open(probe);
	}
	await bounded(starting);
	await untilGuarded(h, child.hostName);
});

test("a Pi that resumes while the guardian is still cleaning up after a dead owner lists the child as pending and leaves it to the guardian, which finishes; the next resume finds the child gone", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("kill");
	h.hosts.respond("hc kill", { gate });
	const { owner, session } = await startedElsewhere(t);
	const hostName = hostNameOf(h.calls());
	// The host holds the guardian's first command until the test lets it go, which a failed assertion must not leave undone.
	try {
		owner.kill();
		await bounded(owner.exited);
		// The guardian has begun, and the host holds its first command.
		await until(() => h.calls().some((call) => call[1] === "kill"));

		const second = h.load({ session });
		await bounded(second.start("resume"));
		assert.match((await second.call({ action: "list" })).content[0].text, /^- orphan: pending, App terminal t-orphan, tools: none \[owner exited; cleanup pending\], outlive: false/);
		await assert.rejects(second.call({ action: "stop", name: "orphan" }), /not this Pi's to stop/);
		await bounded(second.shutdown("resume"));
		assert.deepEqual(h.calls().map((call) => call[1]), ["run", "kill"], "the second Pi ended nothing, and sent nothing");
	} finally {
		h.hosts.open(gate);
	}
	await untilUnguarded(h, hostName);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]], "the guardian finished the cleanup, once");

	// Nothing serves the child now, and the host says it is gone: it is judged from its session, and stopped.
	h.hosts.respond("hc get", { code: 3, stderr: "terminal t-orphan is gone" });
	const third = h.load({ session });
	await third.start("resume");
	await until(() => third.sent.length === 1);
	assert.match(third.sent[0].message.content, /failed: orphan \(id [\w-]+, round 0\): gone \(terminal t-orphan is gone\)/);
	assert.match((await third.call({ action: "list", all: true })).content[0].text, /^- orphan: stopped/);
});

test("a child the host says has ended, while its guardian is still cleaning up, is not stopped on resume, because its record is not removed: its result is judged from its session and reported, and the guardian removes the record", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("kill");
	h.hosts.respond("hc kill", { gate });
	const { owner, session, child } = await startedElsewhere(t);
	const hostName = hostNameOf(h.calls());
	try {
		owner.kill();
		await bounded(owner.exited);
		await until(() => h.calls().some((call) => call[1] === "kill"));
		// The terminal has ended, though its record is still to be removed, and the child wrote its answer before its owner died.
		h.hosts.respond("hc get", { stdout: JSON.stringify({ address: "t-orphan", state: "exited" }) });
		writeSession(child.sessionDir, [user("x"), assistant("answered before the owner died", "stop")]);

		const second = h.load({ session });
		await second.startRun();
		await bounded(second.start("resume"));
		await second.endRun();

		assert.equal(reports(second).length, 1);
		assert.match(reports(second)[0].message.content, /complete: orphan[\s\S]*answered before the owner died/);
		const row = await rowOf(second, true);
		assert.match(row, /^- orphan: complete/, "it is still listed as running: nothing has removed its record");
		assert.match(row, /\[owner exited; cleanup pending\]/);
		assert.deepEqual(h.calls().map((call) => call[1]), ["run", "kill"], "this Pi removed nothing: that is the guardian's");
	} finally {
		h.hosts.open(gate);
	}
	await untilUnguarded(h, hostName);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]], "the guardian removed the record, as the one that serves the guard");

	// The host no longer has it, and nothing serves it: the next session start removes what is left, and stops it.
	h.hosts.respond("hc get", { code: 3, stderr: "terminal t-orphan is gone" });
	const third = h.load({ session });
	await bounded(third.start("resume"));
	await until(async () => /^- orphan: stopped/.test(await rowOf(third, true)));
	assert.equal(third.sent.length, 0, "the parent has the result already");
});

for (const left of ["other", "pending", "gave up", "orphaned", "unknown"] as const) {
	test(`a report that never reached the transcript is sent again on resume exactly once, when the child is left to someone else (${left}), ${left === "other" ? "unless the Pi that owns it lives: that one's to send" : "whatever is left of its cleanup"}`, async (t) => {
		const h = harness(t, "app");
		await h.start();
		h.hold = true;
		h.hosts.respond("hc wait|review", { stdout: HC_DONE });
		const child = childOf(await h.call(startParams));
		const file = writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
		// The report is kept in the session, and sent, and never lands. The child's own file is gone by the time of the resume, so that
		// only what the session kept can make the report again.
		await until(() => h.sent.length === 1);
		rmSync(file);
		await h.shutdown("resume");
		await leave(t, child.hostName, left);

		const next = h.load();
		await next.startRun();
		await next.start("resume");
		await next.endRun();

		assert.equal(reports(next).length, left === "other" ? 0 : 1);
		if (left === "other") return;
		assert.equal(reports(next)[0].message.content, h.sent[0].message.content, "the same report");
		await next.shutdown("resume");
		const third = h.load();
		await third.startRun();
		await third.start("resume");
		await third.endRun();
		assert.equal(reports(third).length, 0, "it landed, so it is not sent again");
	});
}

/** What a child's session holds when the host says it is gone, and what the report of it then says. */
const gone = [
	["judged from its session, which holds its answer", true, /complete: review[\s\S]*answered/],
	["failed, because its session holds no answer", false, /failed: review \(id [\w-]+, round 0\): gone \(terminal t-review is gone\)/],
] as const;

/** What the host answers when it has no such terminal, and when the terminal has ended and its record is still there. */
const noTerminal = { code: 3, stderr: "terminal t-review is gone" };
const endedTerminal = { stdout: JSON.stringify({ address: "t-review", state: "exited" }) };

/** The messages that tell of stranded children. */
const strandedIn = (runtime: { sent: Sent[] }) => runtime.sent.filter((sent) => sent.message.details.stranded !== undefined);

for (const left of ["pending", "unknown"] as const) {
	for (const [what, answered, report] of gone) {
		test(`a child left to someone else (${left}) that the host says is gone is reported, ${what}, but not stopped: whatever serves it removes its record, and this Pi touches nothing`, async (t) => {
			const h = harness(t, "app");
			await h.start();
			const child = childOf(await h.call(startParams));
			if (answered) writeSession(child.sessionDir, [user("x"), assistant("answered", "stop")]);
			await h.shutdown("resume");
			await leave(t, child.hostName, left);
			h.hosts.respond("hc get", noTerminal);

			const next = h.load();
			await next.startRun();
			await bounded(next.start("resume"));
			await next.endRun();

			assert.equal(reports(next).length, 1);
			assert.match(reports(next)[0].message.content, report);
			const row = await rowOf(next, true);
			assert.match(row, new RegExp(`^- review: ${answered ? "complete" : "failed"}`), "it is still listed as running: the host's word that it is gone is not that its record is removed");
			assert.match(row, noted[left]);
			assert.deepEqual(touching(h), [], "no kill and no removal");
			assert.equal(next.sent.length, 1, "and no report of a stranded child: the host says it is gone");

			// What serves it has removed it, and its guard with it: the next session start takes it, removes what is left, and stops it.
			rmSync(guardFile(child.hostName));
			const third = h.load();
			await bounded(third.start("resume"));
			await until(async () => /^- review: stopped/.test(await rowOf(third, true)));
			assert.equal(third.sent.length, 0, "the parent has the report");
		});
	}
}

for (const left of ["gave up", "orphaned"] as const) {
	for (const [what, answered, report] of gone) {
		test(`a child left to someone else (${left}) that the host says is gone has its record removed by this Pi, since nothing else will, and is stopped once that is done, ${what}`, async (t) => {
			const h = harness(t, "app");
			await h.start();
			const child = childOf(await h.call(startParams));
			if (answered) writeSession(child.sessionDir, [user("x"), assistant("answered", "stop")]);
			await h.shutdown("resume");
			await leave(t, child.hostName, left);
			h.hosts.respond("hc get", noTerminal);

			const next = h.load();
			await next.startRun();
			await bounded(next.start("resume"));
			await next.endRun();

			assert.equal(reports(next).length, 1);
			assert.match(reports(next)[0].message.content, report);
			assert.match(await rowOf(next, true), /^- review: stopped/);
			assert.deepEqual(touching(h), [["hc", "rm", "t-review"]], "its record is removed, and nothing is asked to end: it is gone");
			assert.equal(next.sent.length, 1, "and no report of a stranded child: its removal is confirmed");
			// Its guard went with it, so there is nothing to tell another session.
			const other = h.load({ session: newSession("session-2") });
			await bounded(other.start("new"));
			assert.equal(other.sent.length, 0);
		});
	}
}

for (const left of ["gave up", "orphaned"] as const) {
	for (const [says, host] of [["the terminal has ended, and its record is still there", endedTerminal], ["the host has no such terminal", noTerminal]] as const) {
		test(`a child left to someone else (${left}) is not stopped, nor its guard let go, when its record cannot be removed, though ${says}: the person is told, and a later resume tries again`, async (t) => {
			const h = harness(t, "app");
			await h.start();
			const child = childOf(await h.call(startParams));
			writeSession(child.sessionDir, [user("x"), assistant("answered", "stop")]);
			// The session holds a conversation, so that what the parent is told lands in its file.
			converse(h.session);
			await h.shutdown("resume");
			await leave(t, child.hostName, left);
			h.hosts.respond("hc get", host);
			h.hosts.respond("hc rm", { code: 1, stderr: "the host is busy" });

			const next = h.load();
			await next.startRun();
			await bounded(next.start("resume"));
			await next.endRun();

			assert.equal(reports(next).length, 1, "its result is reported all the same");
			const row = await rowOf(next, true);
			assert.match(row, /^- review: complete/, "still listed as running");
			assert.match(row, noted[left]);
			assert.deepEqual(touching(h), [["hc", "rm", "t-review"]], "the removal was tried");
			assert.match(strandedIn(next)[0].message.content, /stranded: review \(host name [\w-]+\) is still on App terminal t-review[\s\S]*Remove it by hand: hc kill t-review, then hc rm t-review\./);
			assert.equal(strandedIn(next).length, 1, "nothing confirmed the removal, so the person is told");

			// Telling the parent does not let the guard go: the record is still there, so another session is told as well.
			const another = h.load({ session: newSession("session-2") });
			await bounded(another.start("new"));
			assert.equal(strandedIn(another).length, 1);

			// The host lets it go now: the next resume removes the record, and only then is the child stopped.
			h.hosts.respond("hc rm", {});
			const third = h.load();
			await bounded(third.start("resume"));
			await until(async () => /^- review: stopped/.test(await rowOf(third, true)));
			assert.deepEqual(touching(h), [["hc", "rm", "t-review"], ["hc", "rm", "t-review"]]);
			assert.equal(strandedIn(third).length, 0, "and it is told no more");
		});
	}
}

test("a stranded child whose record is removed lets go of the guard it was classified by, and of no other: a Pi that guarded it again meanwhile keeps its own, and its guardian still ends the child", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	await leave(t, child.hostName, "gave up");
	h.hosts.respond("hc get", noTerminal);
	const removal = h.hosts.gate("removal");
	h.hosts.respond("hc rm", { gate: removal });

	const next = h.load();
	const starting = next.start("resume");
	let other: Awaited<ReturnType<typeof anotherPi>> | undefined;
	// A failed assertion must not leave the removal held, because the test's cleanup waits for it.
	try {
		await until(() => touching(h).length === 1);
		// The record is being removed. Meanwhile another Pi guards the child again, with a guardian of its own: a new incident of the same host name.
		rmSync(guardFile(child.hostName));
		other = await anotherPi(t, { host: "app", name: "review", hostName: child.hostName, address: child.address }, 50);
	} finally {
		h.hosts.open(removal);
	}
	await bounded(starting);

	// The record was removed here, and the guard of the other Pi is not the one this removal was for: its guardian still ends the child once that Pi is gone.
	other?.kill();
	await until(() => touching(h).filter((call) => call[1] === "rm").length === 2);
	assert.deepEqual(touching(h), [["hc", "rm", "t-review"], ["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("a stranded guard is let go only if it is still the incident the parent was told of: a guard that another Pi wrote while the transcript was read stays, and its child is that Pi's", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("resume");
	await leave(t, child.hostName, "gave up");
	converse(h.session);
	const other = fakeParent(t);
	const { file } = h.session;
	// Pi reads its transcript, to see that it holds the report, after it has seen which guards are stranded. Just then another Pi guards the child again.
	const read = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (path: string, ...rest: unknown[]) => {
		if (path === file) writeGuard(guardFile(child.hostName), { host: "app", name: "review", hostName: child.hostName, address: child.address, owner: ownerOf(other.pid), guardian: { id: "again", pid: other.pid, start: processStart(other.pid) } });
		return (read as (...args: unknown[]) => unknown)(path, ...rest);
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	const next = h.load();
	await bounded(next.start("resume"));
	assert.equal(strandedIn(next).length, 1, "the parent was told of the incident the guard stood for");
	t.mock.restoreAll();
	syncBuiltinESMExports();

	const third = h.load();
	await bounded(third.start("resume"));
	assert.match(await rowOf(third), new RegExp(`\\[owned by another Pi \\(pid ${other.pid}\\)\\]`), "the new guard was not let go: the child is that Pi's");
});

test("TUI: a child left to someone else (gave up) whose agent the host no longer has still has its tab closed by this Pi, since nothing else will, and is stopped only once that is done", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("answered", "stop")]);
	await h.shutdown("resume");
	await leave(t, child.hostName, "gave up");
	h.hosts.respond("herdr agent get", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	h.hosts.respond("herdr tab close", [{ code: 1, stderr: "server busy\n" }, {}]);
	const closes = () => h.calls().filter((call) => call[2] === "close");

	const next = h.load();
	await bounded(next.start("resume"));

	assert.deepEqual(closes(), [["herdr", "tab", "close", "w1:t-review"]], "the agent is gone, and so nothing is asked to end, but its tab may be there");
	assert.match(await rowOf(next, true), /^- review: complete/, "the tab was not closed, so it is not stopped");
	assert.equal(strandedIn(next).length, 1);

	const third = h.load();
	await bounded(third.start("resume"));
	await until(async () => /^- review: stopped/.test(await rowOf(third, true)));
	assert.equal(closes().length, 2);
	assert.equal(h.calls().filter((call) => call[2] === "send-keys").length, 0);
});

test("a Pi that resumes after the guardian gave up lists the child as unconfirmed, with the commands that remove it, and tells the parent once; the guard goes once the parent has the report, and the next resume takes the child again if the host still has it", async (t) => {
	const h = harness(t, "app", { timing: { giveUpMs: 300 } });
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	await h.start();
	const child = childOf(await h.call(startParams));
	await untilGuarded(h, child.hostName);
	const owner = fakeParent(t);
	handOver(child.hostName, { owner: ownerOf(owner.pid) });
	await h.shutdown("resume");
	// The owner dies, its guardian cannot remove the child, and gives up.
	owner.kill();
	await bounded(owner.exited);
	await untilUnguarded(h, child.hostName);

	const next = h.load();
	await next.start("resume");

	assert.equal(next.sent.length, 1);
	assert.match(next.sent[0].message.content, /stranded: review \(host name [\w-]+\) is still on App terminal t-review\. Its guardian gave up on .*\. The host last said: hc rm failed: the terminal is still running\. Remove it by hand: hc kill t-review, then hc rm t-review\./);
	assert.match(await rowOf(next), noted["gave up"]);
	assert.deepEqual(h.guardians(), [], "this Pi did not take it over");

	// The report is in the session file now, so the guard goes. The child is nobody's, and the host still has it.
	converse(h.session);
	await next.endRun();
	const third = h.load();
	await third.start("resume");
	await untilGuarded(h, child.hostName);
	assert.equal(third.sent.length, 0, "the parent has been told");
	assert.match((await third.call({ action: "list" })).content[0].text, /^- review: pending, App terminal t-review/);
});

test("a child that is guarded again after its stranded report was acknowledged, and strands again, is reported again: the earlier acknowledgement is not for the new incident", async (t) => {
	const h = harness(t, "app", { timing: { giveUpMs: 300 } });
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	await h.start();
	const child = childOf(await h.call(startParams));
	await untilGuarded(h, child.hostName);
	/** The owner of the child dies once `runtime` is gone, and its guardian cannot remove the child, and gives up. */
	const strand = async (runtime: Runtime) => {
		const owner = fakeParent(t);
		handOver(child.hostName, { owner: ownerOf(owner.pid) });
		await runtime.shutdown("resume");
		owner.kill();
		await bounded(owner.exited);
		await untilUnguarded(h, child.hostName);
	};
	await strand(h);
	const next = h.load();
	await next.start("resume");
	assert.equal(strandedIn(next).length, 1);
	// The report is in the session file, so the guard goes: the child is nobody's, and the host still has it.
	converse(h.session);
	await next.endRun();

	// The next resume guards it again, and again its owner dies and its guardian gives up.
	const third = h.load();
	await third.start("resume");
	await untilGuarded(h, child.hostName);
	await strand(third);

	const fourth = h.load();
	await fourth.start("resume");

	assert.equal(strandedIn(fourth).length, 1, "this is a new incident, and the parent has not been told of it");
	assert.match(strandedIn(fourth)[0].message.content, /stranded: review/);
	await fourth.endRun();
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(strandedIn(other).length, 0, "and once its report is in the session file, its guard goes");
});

test("a Pi that resumes after the owner and its guardian are both gone, with the cleanup not done, lists the child as unconfirmed and tells the parent that nothing serves it", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("kill");
	h.hosts.respond("hc kill", { gate });
	await h.start();
	const child = childOf(await h.call(startParams));
	await untilGuarded(h, child.hostName);
	const owner = fakeParent(t);
	handOver(child.hostName, { owner: ownerOf(owner.pid) });
	await h.shutdown("resume");
	// The host holds the first command of the guardian's cleanup, and the guardian dies in it. A failed assertion must not leave the host's command held.
	try {
		owner.kill();
		await bounded(owner.exited);
		await until(() => h.calls().some((call) => call[1] === "kill"));
		for (const pid of h.guardians(child.hostName)) process.kill(pid, "SIGKILL");
		await untilUnguarded(h, child.hostName);
	} finally {
		h.hosts.open(gate);
	}

	const next = h.load();
	await next.start("resume");

	assert.equal(next.sent.length, 1);
	assert.match(next.sent[0].message.content, /stranded: review \(host name [\w-]+\) is still on App terminal t-review\. Its owner and its guardian are gone[^.]*\. Remove it by hand: hc kill t-review, then hc rm t-review\./);
	assert.doesNotMatch(next.sent[0].message.content, /gave up/);
	assert.match(await rowOf(next), noted.orphaned);
});

test("a guardian of this Pi that has become a zombie is replaced when the session reloads: it serves nothing", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await untilGuarded(h, child.hostName);
	const dead = await zombie(t);
	// The guard names, as its guardian, a process that has ended and only waits to be collected. The real one stands down.
	handOver(child.hostName, { guardian: { id: "old", pid: dead, start: processStart(dead) } });
	await h.shutdown("reload");
	await untilUnguarded(h, child.hostName);

	const next = h.load();
	await next.start("reload");

	await untilGuarded(h, child.hostName);
});

test("an outlive child has no guard, so a Pi that resumes the session takes it: it asks the host, watches it again and can steer it", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call({ ...startParams, outlive: true }));
	await until(() => h.waits().length === 1);
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");

	assert.deepEqual(h.probes(), [["hc", "get", "t-review", "--json"]]);
	await until(() => h.waits().length === 2);
	await next.call({ action: "steer", name: "review", message: "more" });
	assert.deepEqual(h.calls().at(-1), ["hc", "send", "t-review", envelope("steer", "more", 1)]);
	assert.deepEqual(h.guardians(child.hostName), [], "and nothing guards it");
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a host command that cannot run says nothing about the child, so the child is kept`, async (t) => {
		const h = harness(t, host);
		await h.start();
		await h.call(startParams);
		await h.shutdown("reload");
		// No hc or herdr to ask: only system dirs on PATH, and a herdr that does not exist.
		setEnv(t, { PATH: "/usr/bin:/bin", HERDR_BIN_PATH: "/no/such/herdr" });
		const next = h.load({ timing: { cycleMs: 60_000 } });
		await next.start("reload");
		assert.match((await next.call({ action: "list" })).content[0].text, /^- review: pending/);
		await next.shutdown("reload");
	});
}

test("a host that answers without a state still counts as having the child", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	h.hosts.respond("hc get", { stdout: "{}" });
	const next = h.load();
	await next.start("reload");
	assert.match((await next.call({ action: "list" })).content[0].text, /^- review: pending/);
});

test("a child that was already reported keeps being watched after a reload, and its exit is cleaned up without a second report", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const first = h.hosts.gate("first");
	h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE }, { sleepMs: 600_000 }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("reported", "stop")]);
	h.hosts.open(first);
	await until(() => h.sent.length === 1);
	await h.shutdown("reload");
	// While Pi reloads, the human closes the child.
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });

	const next = h.load();
	await next.start("reload");
	await until(async () => (await next.call({ action: "list", all: true })).details.children?.[0]?.status === "stopped");

	assert.ok(h.calls().some((call) => call[1] === "rm"), "its record is removed");
	assert.equal(next.sent.length, 0, "the result is not sent again");
});
