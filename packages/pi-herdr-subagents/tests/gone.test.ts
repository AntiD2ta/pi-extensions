import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import { childOf, fenced, HC_BLOCKED, HC_DONE as HC_DONE_APP, type Harness, harness, hcExited, intro, labelOf, type Runtime, startParams, untilGuarded, untilUnguarded } from "./harness.ts";
import { assistant, bounded, toolUse, until, user, writeSession } from "./support.ts";

/** The command that removes what the host holds for the child. */
const removal = {
	app: ["hc", "rm", "t-review"],
	tui: ["herdr", "tab", "close", "w1:t-review"],
};
/** The host's answer when it no longer has the child. */
const missing = {
	app: { code: 3, stderr: "no such terminal\n" },
	tui: { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' },
};
const probe = { app: "hc get", tui: "herdr agent get" };
const waitFor = { app: "hc wait|review", tui: "herdr agent wait|review" };

const hasRemoval = (h: Harness, host: "app" | "tui") => h.calls().some((call) => call.join(" ") === removal[host].join(" "));

/** The child is stopped once the removal has finished, which is a little after the host is asked for it. */
const untilStopped = (h: Harness | Runtime, name = "review") =>
	until(async () => (await h.call({ action: "list", all: true })).details.children?.some((child) => child.name === name && child.status === "stopped") === true);

/** Nothing asks a child that is gone to end. */
const asksToEnd = (h: Harness) => h.calls().some((call) => call.includes("kill") || call.includes("send-keys"));

for (const host of ["app", "tui"] as const) {
	test(`${host}: a child the host no longer has is delivered from its session file, stopped, and removed`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), assistant("it finished", "stop")]);
		await h.shutdown("reload");
		h.hosts.respond(probe[host], missing[host]);
		const before = h.calls().length;
		const waits = h.waits().length;

		const next = h.load();
		await next.start("reload");
		assert.deepEqual(h.calls().slice(before), [removal[host]], "the host's record is gone by the time the session has started, and the child is not asked to end");
		await until(() => next.sent.length === 1);

		assert.equal(next.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "it finished")}`);
		assert.equal(h.waits().length, waits, "no monitor for a child that is gone");
		await untilUnguarded(h, child.hostName);
		assert.ok(existsSync(child.sessionDir), "the session dir stays, because it holds the result");

		// The parent has the report, and the child is stopped, so another reload says nothing and asks nothing.
		await next.shutdown("reload");
		const asked = h.probes().length;
		const third = h.load();
		// Whatever it queued goes out when the parent's run settles, so nothing waits on a window.
		await third.startRun();
		await third.start("reload");
		await third.endRun();
		assert.equal(third.sent.length, 0);
		assert.equal(h.probes().length, asked);
	});

	test(`${host}: a child the host no longer has, with no result, fails with the host's reason`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		const file = writeSession(child.sessionDir, [user("x"), toolUse(), user("typed by a person")]);
		await h.shutdown("reload");
		h.hosts.respond(probe[host], missing[host]);

		const next = h.load();
		await next.start("reload");
		await until(() => next.sent.length === 1);

		const steering = "\n\nMessages sent to the child after its task (1):\n- human: typed by a person";
		assert.equal(next.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: gone (${missing[host].stderr.trim()})\nSession file: ${file}${steering}`);
		assert.deepEqual(next.sent[0].message.details.results.map((result) => [result.child.name, result.verdict.status]), [["review", "failed"]]);
		assert.ok(hasRemoval(h, host));
		assert.ok(!asksToEnd(h));
	});

	test(`${host}: a child the host no longer has, whose result the parent already has, is stopped without a message`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), assistant("read already", "stop")]);
		await h.call({ action: "result", name: "review" });
		await h.shutdown("reload");
		h.hosts.respond(probe[host], missing[host]);
		const before = h.calls().length;

		const next = h.load();
		await next.startRun();
		await next.start("reload");
		await next.endRun();

		assert.equal(next.sent.length, 0);
		assert.deepEqual(h.calls().slice(before), [removal[host]]);
		const [listed] = (await next.call({ action: "list", all: true })).details.children ?? [];
		assert.deepEqual([listed.status, listed.delivered], ["stopped", true]);
	});

	test(`${host}: a probe that fails for another reason keeps the child, and removes nothing`, async (t) => {
		const h = harness(t, host);
		await h.start();
		const child = childOf(await h.call(startParams));
		await h.shutdown("reload");
		h.hosts.respond(probe[host], { code: 1, stderr: "cannot reach the host\n" });
		const before = h.calls().length;
		const waits = h.waits().length;

		const next = h.load();
		await next.start("reload");

		await until(() => h.waits().length > waits);
		assert.deepEqual(h.calls().slice(before), []);
		assert.match((await next.call({ action: "list" })).content[0].text, /^- review: pending/);
		await untilGuarded(h, child.hostName);
	});

	// Words that say "not found" are not the host's answer that the child is gone: that is hc's exit 3, or herdr's own error code.
	// Each host has its own way to say it: the other's is no answer here.
	const notTheAnswer = {
		app: [
			{ code: 127, stderr: "sh: hc: command not found\n" },
			{ code: 1, stderr: "terminal not found in the cache\n" },
			{ code: 1, stderr: '{"error":{"code":"agent_not_found"}}' },
			{ code: 1, stderr: '{"error":{"code":"tab_not_found"}}' },
		],
		tui: [
			{ code: 127, stderr: "sh: herdr: command not found\n" },
			{ code: 1, stderr: '{"error":{"code":"workspace_not_found"}}' },
			{ code: 3, stderr: "no such terminal\n" },
			{ code: 3, stderr: '{"error":{"code":"timeout"}}' },
		],
	};
	for (const failure of notTheAnswer[host]) {
		test(`${host}: a probe that fails with ${JSON.stringify(failure.stderr.trim())} says nothing about the child, so it is kept and nothing is removed`, async (t) => {
			const h = harness(t, host);
			await h.start();
			await h.call(startParams);
			await h.shutdown("reload");
			h.hosts.respond(probe[host], failure);
			const before = h.calls().length;
			const waits = h.waits().length;

			const next = h.load();
			await next.start("reload");

			await until(() => h.waits().length > waits);
			assert.deepEqual(h.calls().slice(before), []);
			assert.match((await next.call({ action: "list" })).content[0].text, /^- review: pending/);
			assert.equal(next.sent.length, 0);
		});
	}

	test(`${host}: a probe that succeeds says the child is there, whatever its output says`, async (t) => {
		const h = harness(t, host);
		await h.start();
		await h.call(startParams);
		await h.shutdown("reload");
		h.hosts.respond(probe[host], { stdout: '{"address":"t-review","state":"live","note":"agent not found, no such terminal"}' });
		const before = h.calls().length;
		const waits = h.waits().length;

		const next = h.load();
		await next.start("reload");

		await until(() => h.waits().length > waits);
		assert.deepEqual(h.calls().slice(before), []);
		assert.match((await next.call({ action: "list" })).content[0].text, /^- review: pending/);
	});

	test(`${host}: a child that goes while it is watched is delivered as failed, then stopped and removed`, async (t) => {
		const h = harness(t, host);
		h.hosts.respond(waitFor[host], missing[host]);
		h.hosts.respond(probe[host], missing[host]);
		const child = childOf(await h.call(startParams));
		const file = writeSession(child.sessionDir, [user("x"), toolUse(), user("typed by a person")]);
		await until(() => h.sent.length === 1);

		const steering = "\n\nMessages sent to the child after its task (1):\n- human: typed by a person";
		assert.equal(h.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: gone (${missing[host].stderr.trim()})\nSession file: ${file}${steering}`);
		await until(() => hasRemoval(h, host));
		await untilStopped(h);
		assert.ok(!asksToEnd(h));
		assert.equal(h.waits().length, 1, "the loop ends");
		await untilUnguarded(h, child.hostName);
		const [listed] = (await h.call({ action: "list", all: true })).details.children ?? [];
		assert.deepEqual([listed.status, listed.delivered], ["stopped", true]);
	});

	test(`${host}: a child that goes while it is watched has its result delivered when the file holds one`, async (t) => {
		const h = harness(t, host);
		h.hosts.respond(waitFor[host], missing[host]);
		h.hosts.respond(probe[host], missing[host]);
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), assistant("done, then gone", "stop")]);
		await until(() => h.sent.length === 1);
		assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "done, then gone")}`);
		await until(() => hasRemoval(h, host));
	});
}

test("App: exit code 3 means gone, whatever the text says", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	h.hosts.respond("hc get", { code: 3, stderr: "unknown terminal t-review\n" });
	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.match(next.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): gone \(unknown terminal t-review\)/);
});

test("App: a child that was blocked and then goes is not still blocked afterwards", async (t) => {
	const h = harness(t, "app");
	const exit = h.hosts.gate("exit");
	h.hosts.respond("hc wait|review", [{ stdout: HC_BLOCKED }, { gate: exit, stdout: hcExited(137) }]);
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	h.hosts.open(exit);
	await until(() => h.sent.length === 2);
	assert.equal(h.sent[1].message.details.results[0].child.notice, undefined, "the report does not still say blocked");
	await untilStopped(h);
	const [listed] = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.deepEqual([listed.status, listed.notice], ["stopped", undefined]);
});

test("App: a finished terminal counts as gone, and the reason says so", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await h.shutdown("reload");
	h.hosts.respond("hc get", { stdout: '{"address":"t-review","state":"finished"}' });
	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);
	assert.ok(next.sent[0].message.content.startsWith(`${intro}\n\nfailed: ${labelOf(child)}: gone (the terminal is finished)`));
	assert.ok(hasRemoval(h, "app"));
});

test("App: a child whose program exited is delivered as failed, then stopped and removed without being killed", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(137) });
	const child = childOf(await h.call(startParams));
	const file = writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\nfailed: ${labelOf(child)}: the child exited with code 137\nSession file: ${file}`);
	await until(() => hasRemoval(h, "app"));
	await untilStopped(h);
	assert.ok(!asksToEnd(h));
	await untilUnguarded(h, child.hostName);
});

test("App: a child that finished and then exited has its result delivered, and is stopped and removed", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("it finished, then it exited", "stop")]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.content, `${intro}\n\ncomplete: ${labelOf(child)}\n${fenced("review", "it finished, then it exited")}`);
	await until(() => hasRemoval(h, "app"));
	await untilStopped(h);
	assert.ok(!asksToEnd(h));
});

test("a host that merely fails is not a child that is gone: it is kept, and not removed", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait", { code: 1, stderr: "the core is restarting\n" });
	h.hosts.respond("hc get", { code: 1, stderr: "the core is restarting\n" });
	await h.call(startParams);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /failed: review \(id [\w-]+, round \d+\): lost contact with the host/);
	assert.ok(!hasRemoval(h, "app"), "a removal would have been asked for when the child was settled, long before the report went out");
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(listed.status, "failed", "still listed: the child may be fine");
});

test("a child stopped while the monitor asks whether it is gone is not reported or removed again", async (t) => {
	const h = harness(t, "app");
	const hold = h.hosts.gate("probe");
	h.hosts.respond("hc wait|review", { code: 1, stderr: "the core is restarting\n" });
	h.hosts.respond("hc get", { gate: hold, ...missing.app });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.probes().length === 1);

	// The monitor's question is held until the stop is over: a stop that waited for it would never end, and the question is let go for the test's cleanup.
	let calls = 0;
	try {
		await bounded(h.call({ action: "stop", name: "review" }));
		calls = h.calls().length;
	} finally {
		h.hosts.open(hold);
	}
	await sleep(700);

	assert.equal(h.sent.length, 0);
	assert.equal(h.calls().length, calls, "no second cleanup");
});

test("reading the result of a gone child before its report goes out replaces the report", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("read in time", "stop")]);
	// The parent is in a run, so the report waits, however long the window is.
	await h.startRun();
	await until(() => hasRemoval(h, "app"));
	await untilStopped(h);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nread in time/);
	await h.endRun();
	assert.equal(h.sent.length, 0, "the parent already has it");
});

test("result still works on a stopped child, and says plainly that one without a reply ended", async (t) => {
	const h = harness(t, "app");
	const [done, cut] = [childOf(await h.call(startParams)), childOf(await h.call({ ...startParams, name: "cut" }))];
	writeSession(done.sessionDir, [user("x"), assistant("the reply", "stop")]);
	writeSession(cut.sessionDir, [user("x"), toolUse()]);
	await h.call({ action: "stop", name: "review" });
	await h.call({ action: "stop", name: "cut" });

	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nthe reply/);
	assert.equal((await h.call({ action: "result", name: "cut" })).content[0].text, `stopped: ${labelOf(cut)} ended without a final reply.`);
});

test("list hides stopped children unless asked for all of them", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	const other = childOf(await h.call({ ...startParams, name: "other" }));
	await h.call({ action: "stop", name: "review" });

	const shown = await h.call({ action: "list" });
	assert.equal(shown.content[0].text, `- other: pending, App terminal t-other, tools: read,grep,find,ls, outlive: false, harness: Herdr App, model: provider/model, session dir: ${other.sessionDir}`);
	assert.deepEqual(shown.details.children?.map((child) => child.name), ["other"]);
	const all = await h.call({ action: "list", all: true });
	assert.deepEqual(all.details.children?.map((child) => [child.name, child.status]), [["other", "pending"], ["review", "stopped"]], "the running ones first");
	assert.equal(all.content[0].text.split("\n").length, 2);
});

test("list says how many children are stopped when none is running, and nothing when there never was one", async (t) => {
	const h = harness(t, "app");
	assert.equal((await h.call({ action: "list" })).content[0].text, "No subagents started in this session.");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	const empty = await h.call({ action: "list" });
	assert.equal(empty.content[0].text, "No running subagents (1 stopped; list with all: true).");
	assert.deepEqual(empty.details.children, []);
});

for (const how of ["stop", "gone", "quit"] as const) {
	test(`a name can be used again after its child ended by ${how}`, async (t) => {
		const h = harness(t, "app");
		await h.start();
		// The first wait finds the program exited. The second child's wait blocks, as a wait on a working child does.
		if (how === "gone") h.hosts.respond("hc wait|review", [{ stdout: hcExited(1) }, { sleepMs: 600_000 }]);
		const first = childOf(await h.call(startParams));
		let runtime: Runtime = h;
		if (how === "stop") await h.call({ action: "stop", name: "review" });
		if (how === "gone") {
			await until(() => hasRemoval(h, "app"));
			await untilStopped(h);
		}
		if (how === "quit") {
			await h.shutdown("quit");
			runtime = h.load();
			await runtime.start("resume");
		}

		const second = childOf(await runtime.call(startParams));
		// The first child's report may go out after the new child has the name. It must not touch the new child.
		if (how === "gone") await until(() => h.sent.length === 1);

		assert.notEqual(second.sessionDir, first.sessionDir, "a new child with its own session dir");
		// The name is free again, and the record of the child that had it is still there, after the running one.
		const listed = (await runtime.call({ action: "list", all: true })).details.children ?? [];
		assert.deepEqual(listed.map((child) => [child.name, child.status]), [["review", "pending"], ["review", "stopped"]]);
		assert.deepEqual(listed.map((child) => child.sessionDir), [second.sessionDir, first.sessionDir]);
	});
}

test("a start that fails on a name that was used leaves the stopped child's record as it was", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	h.hosts.respond("hc run", { code: 1, stderr: "name taken" });
	await assert.rejects(h.call(startParams), /hc run failed/);
	const listed = (await h.call({ action: "list", all: true })).details.children ?? [];
	assert.deepEqual(listed.map((child) => [child.name, child.status]), [["review", "stopped"]]);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a child that ends after its result was delivered is stopped and its record removed, with no second report`, async (t) => {
		const h = harness(t, host);
		const first = h.hosts.gate("first");
		const ends = h.hosts.gate("ends");
		if (host === "app") {
			h.hosts.respond("hc wait|review", [{ gate: first, stdout: HC_DONE_APP }, { gate: ends, stdout: hcExited(0) }]);
		} else {
			h.hosts.respond("herdr agent wait|review", { gate: first, stdout: "{}" });
			h.hosts.respond("herdr agent wait|working", { gate: ends, ...missing.tui });
			h.hosts.respond("herdr agent get", missing.tui);
		}
		const child = childOf(await h.call(startParams));
		writeSession(child.sessionDir, [user("x"), assistant("reported", "stop")]);
		h.hosts.open(first);
		await until(() => h.sent.length === 1);
		assert.ok(!hasRemoval(h, host), "the child is still there");

		h.hosts.open(ends);
		await until(() => hasRemoval(h, host));
		await untilStopped(h);

		assert.equal(h.sent.length, 1, "nothing more is sent");
		assert.ok(!asksToEnd(h));
		await untilUnguarded(h, child.hostName);
	});
}

test("a quit that waits for a child's retirement does not end the child a second time", async (t) => {
	const h = harness(t, "app");
	const removal = h.hosts.gate("rm");
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	h.hosts.respond("hc rm", { gate: removal });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	await until(() => hasRemoval(h, "app"));

	// The quit waits for the retirement, which holds the child, from the moment it is asked for.
	const quitting = h.shutdown("quit");
	h.hosts.open(removal);
	await bounded(quitting);

	assert.equal(asksToEnd(h), false, "it is already gone, so nothing asks it to end");
	assert.equal(h.calls().filter((call) => call[1] === "rm").length, 1, "and its record is removed once");
});

test("a removal that fails leaves the child running, listed and guarded, and the next reload tries again", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: hcExited(0) });
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running\n" });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	await until(() => h.sent.length === 1);
	await until(() => hasRemoval(h, "app"));

	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.notEqual(listed.status, "stopped", "the record is still there, so the child is not stopped");
	await untilGuarded(h, child.hostName);

	await h.shutdown("reload");
	h.hosts.respond("hc rm", {});
	const next = h.load();
	await next.start("reload");
	await until(async () => (await next.call({ action: "list", all: true })).details.children?.[0].status === "stopped");
	await untilUnguarded(h, child.hostName);
	assert.equal(next.sent.length, 0, "the result is not sent again");
});
