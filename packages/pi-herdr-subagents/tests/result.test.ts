import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";

import { childOf, harness, startParams } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

async function started(t: TestContext, host: "app" | "tui") {
	const h = harness(t, host);
	const child = childOf(await h.call(startParams));
	return { h, child };
}

test("result reads the final reply from the session file, without waiting on the host", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("Review src/x.ts"), toolUse(), assistant("No findings.", "stop")]);
	const result = await Promise.race([h.call({ action: "result", name: "review" }), sleep(2000).then(() => assert.fail("result blocked"))]);
	assert.equal(result.content[0].text, "complete: review\n\nNo findings.");
	assert.equal(result.details.action, "result");
	assert.equal(result.details.verdict?.status, "complete");
	assert.equal(childOf(result).status, "complete");
	assert.notEqual(result.isError, true);
	assert.deepEqual(h.calls().slice(1), [], "result runs no host command");
});

test("result on a child that is still working says so and tells the parent not to poll", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("Review src/x.ts"), toolUse()]);
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.content[0].text, "pending: review is still working. Its result arrives as a subagent-result message; do not poll.");
	assert.equal(result.details.verdict?.status, "pending");
	assert.equal(childOf(result).status, "pending");
	assert.equal(childOf(result).delivered, false);
	assert.notEqual(result.isError, true);
});

test("a child with no session file yet is pending, not failed", async (t) => {
	const { h } = await started(t, "app");
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.details.verdict?.status, "pending");
	assert.notEqual(result.isError, true);
	assert.match(result.content[0].text, /^pending: review is still working\. It has no session file yet\./);
});

test("a child that errored is failed, flagged as an error, and points at its session file", async (t) => {
	const { h, child } = await started(t, "app");
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "Request timed out." })]);
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.isError, true);
	assert.equal(result.details.verdict?.status, "failed");
	assert.equal(childOf(result).status, "failed");
	assert.equal(result.content[0].text, `failed: review: child hit an error: Request timed out.\nSession file: ${file}`);
});

test("messages sent to the child after its task are listed, parent and human apart", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [
		user("Review src/x.ts"),
		assistant("first pass", "stop"),
		user('<hc from="t1w">also check src/y.ts</hc>'),
		assistant("second pass", "stop"),
		user("please skip the tests directory"),
		assistant("final answer", "stop"),
	]);
	const result = await h.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check src/y.ts" },
		{ source: "human", text: "please skip the tests directory" },
	]);
	assert.equal(
		result.content[0].text,
		"complete: review\n\nfinal answer\n\nMessages sent to the child after its task (2):\n- parent: also check src/y.ts\n- human: please skip the tests directory",
	);
});

test("TUI: steering is told apart by the texts this session sent", async (t) => {
	const { h, child } = await started(t, "tui");
	await h.call({ action: "steer", name: "review", message: "also check src/y.ts" });
	writeSession(child.sessionDir, [
		user("Review src/x.ts"),
		assistant("first pass", "stop"),
		user("also check src/y.ts"),
		assistant("second pass", "stop"),
		user("typed in the tab by a person"),
		assistant("final answer", "stop"),
	]);
	const result = await h.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check src/y.ts" },
		{ source: "human", text: "typed in the tab by a person" },
	]);
});

test("long steering messages are shortened for the model and stay whole in details", async (t) => {
	const { h, child } = await started(t, "app");
	const long = "x".repeat(600);
	writeSession(child.sessionDir, [user("task"), assistant("first", "stop"), user(long), assistant("final", "stop")]);
	const result = await h.call({ action: "result", name: "review" });
	assert.ok(result.content[0].text.includes(`- human: ${"x".repeat(500)}…`));
	assert.ok(!result.content[0].text.includes("x".repeat(501)));
	assert.equal(result.details.verdict?.steering[0].text, long);
});

test("a long host note is shortened in the pending text", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent wait|review", { stdout: "n".repeat(1000) });
	h.hosts.respond("herdr agent wait|working", { sleepMs: 600_000 });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await until(() => h.waits().length >= 2);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	assert.ok(text.includes(`Host said: ${"n".repeat(300)}….`));
	assert.ok(!text.includes("n".repeat(301)));
});

test("a long final reply is truncated for the model with a pointer to the full text", async (t) => {
	const { h, child } = await started(t, "app");
	const long = "line of output\n".repeat(20_000);
	const file = writeSession(child.sessionDir, [user("x"), assistant(long, "stop")]);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	assert.ok(text.length < 60_000, `text is ${text.length} characters`);
	assert.match(text, /\[Output truncated/);
	assert.ok(text.includes(file));
});

test("the reply is not copied into details", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant("a".repeat(5000), "stop")]);
	const result = await h.call({ action: "result", name: "review" });
	assert.ok(JSON.stringify(result.details).length < 3000);
});

test("result for a name this session did not start lists the names it did", async (t) => {
	const { h } = await started(t, "app");
	await assert.rejects(h.call({ action: "result", name: "ghost" }), /no child named "ghost" in this session\. Known: review/);
	await assert.rejects(h.call({ action: "result" }), /result requires name/);
});

test("reading a settled result marks it delivered, and reading a pending one does not", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	assert.equal(childOf(await h.call({ action: "result", name: "review" })).delivered, false);
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	assert.equal(childOf(await h.call({ action: "result", name: "review" })).delivered, true);
	assert.equal(h.session.children().filter(([event]) => event === "result").length, 1);
	await h.call({ action: "result", name: "review" });
	assert.equal(h.session.children().filter(([event]) => event === "result").length, 1, "a second read adds nothing");
});

test("a stopped child can still be read: its session file holds the result, and the host is not asked", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant("finished before the stop", "stop")]);
	await h.call({ action: "stop", name: "review" });
	const calls = h.hosts.calls().length;
	const recorded = h.session.entries.length;
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(h.hosts.calls().length, calls);
	assert.equal(h.session.entries.length, recorded, "reading a stopped child changes nothing on record");
	assert.match(result.content[0].text, /^complete: review\n\nfinished before the stop/);
	assert.equal(childOf(result).status, "stopped");
});

test("a stopped child with no session file is failed, not pending", async (t) => {
	const { h } = await started(t, "app");
	await h.call({ action: "stop", name: "review" });
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.details.verdict?.status, "failed");
	assert.equal(result.isError, true);
});

test("right after a steer the old reply is not the result, until the child has taken the steer in", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop")]);
	await h.call({ action: "steer", name: "review", message: "more" });
	const early = await h.call({ action: "result", name: "review" });
	assert.equal(early.details.verdict?.status, "pending");
	assert.equal(childOf(early).delivered, false);
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop"), user('<hc from="t1w">more</hc>'), assistant("second reply", "stop")]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review\n\nsecond reply/);
});

test("a child that errored before a steer is not reported failed again until it has taken the steer in", async (t) => {
	const { h, child } = await started(t, "tui");
	writeSession(child.sessionDir, [user("task"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	await h.call({ action: "steer", name: "review", message: "try again" });
	assert.equal((await h.call({ action: "result", name: "review" })).details.verdict?.status, "pending");
});
