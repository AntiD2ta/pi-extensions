import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { envelope } from "../acceptance.ts";
import { CHILD_ENTRY } from "../children.ts";
import { childOf, fenced, HC_DONE, harness, hcExited, intro, newSession, startParams } from "./harness.ts";
import { assistant, setEnv, toolUse, until, user, writeSession } from "./support.ts";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const stopCalls = (host: "app" | "tui", hostName: string) =>
	host === "app"
		? [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]
		: [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-review"]];

/** A state file as an earlier process, with the same pid, would have left it. */
function staleFile(h: { agentDir: string }) {
	const dir = join(h.agentDir, "subagents", ".watch");
	mkdirSync(dir, { recursive: true });
	return join(dir, `watch-${process.pid}.json`);
}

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
		await until(() => !alive(oldWait), 30_000);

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
		assert.deepEqual(await h.endedByWatcher(), stopCalls(host, child.hostName), "and the watcher still covers it if Pi dies");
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

	writeSession(child.sessionDir, [user("x"), assistant("finished later", "stop")]);
	h.hosts.open(second);
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: review\n${fenced("review", "finished later")}`);
	assert.equal(h.sent.length, 0);
	await sleep(300);
	assert.equal(next.sent.length, 1);
});

test("a result that settled while no monitor ran is delivered once after the reload", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	writeSession(child.sessionDir, [user("x"), assistant("finished in the gap", "stop")]);

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: review\n${fenced("review", "finished in the gap")}`);
	assert.deepEqual(next.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.sent.length, 0, "the old runtime sent nothing");
	await sleep(300);
	assert.equal(next.sent.length, 1);

	// The report landed, so another reload does not send it again. The child is still watched, for its end.
	await next.shutdown("reload");
	const waits = h.waits().length;
	const third = h.load();
	await third.start("reload");
	await until(() => h.waits().length > waits);
	await sleep(300);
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
	assert.equal(next.sent[0].message.content, `${intro}\n\nfailed: review: child turn was aborted\n${fenced("review", "stopped by the user")}\nSession file: ${file}`);
});

test("a result still waiting in the batch window when the session reloads is not lost", async (t) => {
	const h = harness(t, "app", { timing: { batchMs: 1000 } });
	await h.start();
	const gate = h.hosts.gate("review");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("almost sent", "stop")]);
	h.hosts.open(gate);
	await sleep(300);
	assert.equal(h.sent.length, 0);
	await h.shutdown("reload");
	await sleep(1200);
	assert.equal(h.sent.length, 0, "the old runtime does not send after it is gone");

	const next = h.load({ timing: { batchMs: 100 } });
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
	await third.start("reload");
	await sleep(500);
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
	await next.start("resume");
	await sleep(600);
	assert.equal(next.sent.length, 0);
	const [listed] = (await next.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.delivered, true);
});

test("a report recorded as delivered whose message never reached the transcript is sent again once", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hold = true;
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("the reply", "stop")]);
	await until(() => h.sent.length === 1);
	// Pi tells the extension the message ended, and writes it to the session just after. It died in between.
	h.endMessage();
	const [event, recorded] = h.session.children().at(-1) ?? [];
	assert.deepEqual([event, recorded?.delivered], ["result", true], "the record says delivered");
	await h.shutdown("resume");

	const next = h.load();
	await next.start("resume");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, h.sent[0].message.content);
	await sleep(300);
	assert.equal(next.sent.length, 1);

	// This time it lands, so a later resume leaves it alone.
	await next.shutdown("resume");
	const third = h.load();
	await third.start("resume");
	await sleep(500);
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
	await kept.start("resume");
	await sleep(600);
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
		assert.deepEqual(h.stateFiles(), []);
		const listed = (await h.call({ action: "list", all: true })).details.children?.map((entry) => [entry.name, entry.status]);
		assert.deepEqual(listed, [["review", "stopped"], ["keeper", "pending"]]);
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
	assert.deepEqual([listed.name, listed.status, listed.steers, listed.round], ["review", "pending", ["more"], 1]);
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
	assert.equal(h.stateFiles().length, 1, "the child is still on the watcher's list");

	await other.shutdown("quit");
	assert.deepEqual(h.calls().slice(before), stopCalls("app", child.hostName));
	assert.deepEqual(h.stateFiles(), []);
});

test("a second session adds its children to the watcher's list without dropping the first one's", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("new");
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	await other.call({ ...startParams, name: "second" });
	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")).sort(), ["hc kill t-review", "hc kill t-second", "hc rm t-review", "hc rm t-second"]);
});

test("another session's children stay on the list even when the watcher has died", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	const [file] = h.stateFiles();
	await until(() => h.watcherProcesses(file).length === 1);
	await h.shutdown("new");
	for (const pid of h.watcherProcesses(file)) process.kill(pid, "SIGKILL");
	await until(() => h.watcherProcesses(file).length === 0);
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");

	await other.call({ ...startParams, name: "second" });

	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")).sort(), ["hc kill t-review", "hc kill t-second", "hc rm t-review", "hc rm t-second"]);
});

test("one watcher serves the process across reloads", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	const [file] = h.stateFiles();
	await until(() => h.watcherProcesses(file).length === 1);
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	await next.call({ ...startParams, name: "second" });
	await sleep(400);
	assert.deepEqual(h.stateFiles(), [file], "the same state file");
	assert.equal(h.watcherProcesses(file).length, 1, "and the same watcher");
	await next.shutdown("quit");
	assert.deepEqual(h.stateFiles(), []);
});

test("emptying the list and filling it again at once does not leave two watchers on one file", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	const [file] = h.stateFiles();
	await until(() => h.watcherProcesses(file).length === 1);

	// The first watcher has not looked since the file went, so it does not know it was replaced.
	await h.call({ action: "stop", name: "review" });
	await h.call({ ...startParams, name: "again" });

	await until(() => h.watcherProcesses(file).length === 1, 60_000);
	await sleep(2500);
	assert.equal(h.watcherProcesses(file).length, 1, "the old watcher saw it was replaced and ended");
});

test("a stale state file whose owner is another process is ignored, not acted on", async (t) => {
	const h = harness(t, "app");
	await h.start();
	// A file left by an earlier process with the same pid: its watcher died, so it protects nothing.
	const stale = staleFile(h);
	writeFileSync(stale, JSON.stringify({ owner: "another-process", watcher: 2 ** 30, token: "old", children: [{ host: "app", name: "ghost", hostName: "ghost-aaaaaa", address: "t-ghost" }] }));
	await h.shutdown("quit");
	assert.deepEqual(h.calls(), [], "no cleanup command for the stale entry");
	assert.equal(existsSync(stale), false);
});

test("a stale state file does not keep a new watcher from starting, and its entries are not carried over", async (t) => {
	const h = harness(t, "app");
	const stale = staleFile(h);
	writeFileSync(stale, JSON.stringify({ owner: "another-process", watcher: 2 ** 30, token: "old", children: [{ host: "app", name: "ghost", hostName: "ghost-aaaaaa", address: "t-ghost", session: "old" }] }));
	await h.start();
	await h.call(startParams);
	await until(() => h.watcherProcesses(stale).length === 1);
	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")), ["hc kill t-review", "hc rm t-review"], "only this process's child is on the list");
});

test("whatever happened to a child, a reload brings back what list showed, read from entries that went through JSON", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.call({ action: "steer", name: "review", message: "more" });
	writeSession(child.sessionDir, [user("x"), assistant("first", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	const shape = (children: Array<Record<string, unknown>> | undefined) => children?.map((entry) => [entry.name, entry.hostName, entry.status, entry.steers, entry.round, entry.delivered]);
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
	await sleep(300);
	assert.deepEqual(h.hosts.calls(), [], "no probe, no wait, no cleanup");
	assert.equal(h.session.entries.length, entries, "and no entry");
	assert.deepEqual(h.stateFiles(), []);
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

test("a session resumed in a new process puts its children on a new watcher's list", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("resume");
	// A new Pi process has no watcher and no state file of its own.
	const [file] = h.stateFiles();
	const old = h.watcherProcesses(file);
	for (const pid of old) process.kill(pid, "SIGKILL");
	rmSync(file);

	const next = h.load();
	await next.start("resume");

	await until(() => h.watcherProcesses(file).length === 1);
	assert.ok(!old.includes(h.watcherProcesses(file)[0]), "a new watcher, not the old one");
	assert.deepEqual((await h.endedByWatcher()).map((call) => call.join(" ")), ["hc kill t-review", "hc rm t-review"]);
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
