import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { CHILD_ENTRY } from "../children.ts";
import { childOf, HC_DONE, harness, newSession, startParams } from "./harness.ts";
import { assistant, setEnv, toolUse, until, user, writeSession } from "./support.ts";

const intro = "Subagent report (automatic, not from the user):";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

const probe = {
	app: ["hc", "get", "t-review", "--json"],
	tui: ["herdr", "agent", "get", "review"],
};
const steerCall = {
	app: ["hc", "send", "review", "more"],
	tui: ["herdr", "agent", "prompt", "review", "more"],
};
const stopCalls = {
	app: [["hc", "kill", "review"], ["hc", "rm", "t-review"]],
	tui: [["herdr", "agent", "send-keys", "review", "ctrl+d"], ["herdr", "tab", "close", "w1:t-review"]],
};

for (const host of ["app", "tui"] as const) {
	test(`${host}: a reload leaves the children running, and the next session start adopts them and watches them again`, async (t) => {
		const h = harness(t, host);
		await h.start("startup");
		await h.call(startParams);
		await until(() => h.waits().length === 1);
		const [oldWait] = h.waitPids();
		const before = h.calls();

		await h.shutdown("reload");

		assert.deepEqual(h.calls(), before, "a reload sends the children no cleanup command");
		await until(() => !alive(oldWait), 30_000);
		assert.deepEqual(h.watched()?.map((child) => child.name), ["review"], "the watcher still lists the child");

		const next = h.load();
		await next.start("reload");

		assert.deepEqual(h.probes(), [probe[host]], "the host is asked whether the child is still there");
		await until(() => h.waits().length === 2);
		const [listed] = (await next.call({ action: "list" })).details.children ?? [];
		assert.deepEqual([listed.name, listed.status, listed.host], ["review", "pending", host]);
		await next.call({ action: "steer", name: "review", message: "more" });
		assert.deepEqual(h.calls().at(-1), steerCall[host]);
		assert.deepEqual(h.watched()?.map((child) => child.name), ["review"]);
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
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: review\n\nfinished later`);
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
	assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: review\n\nfinished in the gap`);
	assert.deepEqual(next.sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.equal(h.sent.length, 0, "the old runtime sent nothing");
	await sleep(300);
	assert.equal(next.sent.length, 1);

	// It is recorded as delivered, so another reload does not send it again or watch the child.
	await next.shutdown("reload");
	const waits = h.waits().length;
	const third = h.load();
	await third.start("reload");
	await sleep(500);
	assert.equal(third.sent.length, 0);
	assert.equal(h.waits().length, waits);
	const [listed] = (await third.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.status, listed.delivered], ["complete", true]);
});

test("a failure that happened in the gap is delivered after the reload too", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.equal(next.sent[0].message.content, `${intro}\n\nfailed: review: child hit an error: overloaded\nSession file: ${file}`);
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
		await h.call(startParams);
		await h.call({ ...startParams, name: "keeper", outlive: true });
		const before = h.calls().length;

		await h.shutdown("quit");

		const after = h.calls().slice(before);
		assert.deepEqual(after, stopCalls[host], "the non-outlive child is ended and the outlive one is left");
		assert.deepEqual(h.stateFiles(), []);
		assert.deepEqual(h.session.children().filter(([event]) => event === "stop").map(([, child]) => child.name), ["review"]);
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

test("switching to another session keeps the children running, and a later quit ends them", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	const before = h.calls().length;

	await h.shutdown("new");
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");

	assert.equal(h.calls().length, before, "the switch ended nothing");
	assert.deepEqual(h.watched()?.map((child) => child.name), ["review"], "the child is still on the watcher's list");

	await other.shutdown("quit");
	assert.deepEqual(h.calls().slice(before), stopCalls.app);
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
	assert.deepEqual(h.watched()?.map((child) => child.name).sort(), ["review", "second"]);
	await other.call({ action: "stop", name: "second" });
	assert.deepEqual(h.watched()?.map((child) => child.name), ["review"]);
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

test("a stale state file whose watcher is gone is ignored, not acted on", async (t) => {
	const h = harness(t, "app");
	await h.start();
	// A file left by an earlier process with the same pid: its watcher died, so it protects nothing.
	const dir = `${h.tmp}/pi-herdr-subagents`;
	const stale = `${dir}/watch-${process.pid}.json`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(stale, JSON.stringify({ watcher: 2 ** 30, children: [{ host: "app", name: "ghost", address: "t-ghost" }] }));
	await h.shutdown("quit");
	assert.deepEqual(h.calls(), [], "no cleanup command for the stale entry");
	assert.equal(existsSync(stale), false);
});

test("a stale state file does not keep a new watcher from starting", async (t) => {
	const h = harness(t, "app");
	const dir = `${h.tmp}/pi-herdr-subagents`;
	const stale = `${dir}/watch-${process.pid}.json`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(stale, JSON.stringify({ watcher: 2 ** 30, children: [{ host: "app", name: "ghost", address: "t-ghost", session: "old" }] }));
	await h.start();
	await h.call(startParams);
	await until(() => h.watcherProcesses(stale).length === 1);
	assert.deepEqual(h.watched()?.map((child) => child.name), ["review"], "the stale entry is gone");
	assert.ok(JSON.parse(readFileSync(stale, "utf8")).watcher !== 2 ** 30);
});

test("every change to a child is on record as its own snapshot", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.call({ action: "steer", name: "review", message: "more" });
	writeSession(child.sessionDir, [user("x"), assistant("first", "stop"), user('<hc from="t1w">more</hc>'), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	await h.call({ action: "stop", name: "review" });

	const records = h.session.children();
	assert.deepEqual(records.map(([event]) => event), ["start", "steer", "result", "stop"]);
	assert.ok(h.session.entries.every((entry) => entry.type === "custom" && entry.customType === CHILD_ENTRY));
	assert.deepEqual(records.map(([, record]) => [record.status, record.round, record.delivered, record.steers]), [
		["pending", 0, false, []],
		["pending", 1, false, ["more"]],
		["complete", 1, true, ["more"]],
		["stopped", 1, true, ["more"]],
	]);
	assert.equal(records[0][1].address, "t-review");
	assert.equal(records[0][1].sessionDir, child.sessionDir);
});

test("a monitor's note about the host is not persisted", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: '{"ended":true,"reason":"status","status":"blocked"}' });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	assert.match((await h.call({ action: "list" })).content[0].text, /host said: reason status, status blocked/, "the note is there to be persisted");
	// The child finishes, and reading its result records it with the note still on the child.
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	assert.ok(h.session.children().some(([event]) => event === "result"));
	assert.ok(!JSON.stringify(h.session.entries).includes("reason status"), "the host's words stay out of the session");
});

test("steers survive a reload, so a TUI steer is still told from a human's message", async (t) => {
	const h = harness(t, "tui");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.call({ action: "steer", name: "review", message: "also check y" });
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	writeSession(child.sessionDir, [
		user("task"),
		assistant("first", "stop"),
		user("also check y"),
		assistant("second", "stop"),
		user("a person typed this"),
		assistant("final", "stop"),
	]);
	const result = await next.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check y" },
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
			child: { host: "app", name: "review", address: "t-review", cwd: "/x", sessionDir: "/y", outlive: false, tools: [], status: "pending", steers: [], round: 0, delivered: false },
		},
	});
	await h.start("resume");
	assert.deepEqual(h.probes(), []);
	assert.deepEqual(h.waits(), []);
	assert.equal((await h.call({ action: "list" })).content[0].text, "No subagents started in this session.");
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

test("the session file is the source of truth: children come back from entries read off disk", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.call({ action: "steer", name: "review", message: "more" });
	// Round-trip through JSON, as a resume reads the session file from disk.
	const reread = newSession("session-1");
	reread.entries.push(...(JSON.parse(JSON.stringify(h.session.entries)) as typeof h.session.entries));
	await h.shutdown("resume");
	const resumed = h.load({ session: reread });
	await resumed.start("resume");
	const [listed] = (await resumed.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.name, listed.steers, listed.round], ["review", ["more"], 1]);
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

	assert.deepEqual(h.watched()?.map((child) => child.name), ["review"]);
	await until(() => h.watcherProcesses(file).length === 1);
	assert.ok(!old.includes(h.watcherProcesses(file)[0]), "a new watcher, not the old one");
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

const goodRecord = { host: "app", name: "review", address: "t-review", cwd: "/x", sessionDir: "/y", outlive: false, tools: [], status: "pending", steers: [], round: 0, delivered: false };

test("a record with any field wrong is ignored on restore, and a whole one is kept", async (t) => {
	const breakages: Array<[string, Record<string, unknown>]> = [
		["host", { host: "other" }],
		["name", { name: 7 }],
		["cwd", { cwd: undefined }],
		["sessionDir", { sessionDir: 3 }],
		["outlive", { outlive: "no" }],
		["tools", { tools: "read" }],
		["status", { status: "weird" }],
		["steers", { steers: [1] }],
		["round", { round: "1" }],
		["delivered", { delivered: 0 }],
	];
	const h = harness(t, "app");
	for (const [, change] of breakages) {
		h.session.entries.push({ type: "custom", customType: CHILD_ENTRY, data: { event: "start", child: { ...goodRecord, name: `broken-${h.session.entries.length}`, ...change } } });
	}
	h.session.entries.push({ type: "custom", customType: CHILD_ENTRY, data: { event: "start", child: goodRecord } });
	await h.start("resume");
	assert.deepEqual(((await h.call({ action: "list" })).details.children ?? []).map((child) => child.name), ["review"]);
});
