import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

import { envelope } from "../acceptance.ts";
import { childOf, fenced, HC_DONE, harness, labelOf, startParams, untilWaits } from "./harness.ts";
import { assistant, bounded, toolUse, until, user, writeSession } from "./support.ts";

async function started(t: TestContext, host: "app" | "tui") {
	const h = harness(t, host);
	const child = childOf(await h.call(startParams));
	return { h, child };
}

test("result reads the final reply from the session file, without waiting on the host", async (t) => {
	const h = harness(t, "app");
	// The host holds the monitor's wait, and never answers it while the test looks: whatever result does, it does without the host.
	// The wait is let go at the end, so that a read that waited for it fails the test and still lets the teardown finish.
	const hold = h.hosts.gate("wait");
	h.hosts.respond("hc wait", { gate: hold });
	try {
		const child = childOf(await bounded(h.call(startParams)));
		await until(() => h.waits().length === 1);
		const asked = h.hosts.calls();
		writeSession(child.sessionDir, [user("Review src/x.ts"), toolUse(), assistant("No findings.", "stop")]);
		// A read that waited for the host would never end, so the wait for it is bounded.
		const result = await bounded(h.call({ action: "result", name: "review" }));
		assert.equal(result.content[0].text, `complete: ${labelOf(child)}\n${fenced("review", "No findings.")}`);
		assert.equal(result.details.action, "result");
		assert.equal(result.details.verdict?.status, "complete");
		assert.equal(childOf(result).status, "complete");
		assert.notEqual(result.isError, true);
		assert.deepEqual(h.hosts.calls(), asked, "result asked the host nothing, and so waited for nothing it said");
	} finally {
		h.hosts.open(hold);
	}
});

test("result on a child that is still working says so and tells the parent not to poll", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("Review src/x.ts"), toolUse()]);
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.content[0].text, `pending: ${labelOf(child)} is still working. Its result arrives as a subagent-result message; do not poll.`);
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
	assert.match(result.content[0].text, /^pending: review \(id [\w-]+, round \d+\) is still working\. It has no session file yet\./);
});

test("a child whose turn was aborted is failed, flagged as an error, and points at its session file", async (t) => {
	const { h, child } = await started(t, "app");
	const file = writeSession(child.sessionDir, [user("x"), assistant(undefined, "aborted", { errorMessage: "Request was aborted." })]);
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(result.isError, true);
	assert.equal(result.details.verdict?.status, "failed");
	assert.equal(childOf(result).status, "failed");
	assert.equal(result.content[0].text, `failed: ${labelOf(child)}: child turn was aborted\n${fenced("review", "Request was aborted.")}\nSession file: ${file}`);
});

test("a provider error Pi may retry is no result yet: result says the child may recover, and does not count it as delivered", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	const result = await h.call({ action: "result", name: "review" });
	assert.match(result.content[0].text, /^pending: review \(id [\w-]+, round \d+\) reported an error and may recover\./);
	assert.notEqual(result.isError, true);
	assert.deepEqual([childOf(result).status, childOf(result).delivered], ["pending", false]);
});

test("messages sent to the child after its task are listed, parent and human apart", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [
		user(envelope("task", "Review src/x.ts")),
		assistant("first pass", "stop"),
		user(`<hc from="t1w">${envelope("steer", "also check src/y.ts", 1)}</hc>`),
		assistant("second pass", "stop"),
		user("please skip the tests directory"),
		assistant("final answer", "stop"),
	]);
	const result = await h.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check src/y.ts", round: 1 },
		{ source: "human", text: "please skip the tests directory" },
	]);
	assert.equal(
		result.content[0].text,
		`complete: ${labelOf(child)}\n${fenced("review", "final answer")}\n\nMessages sent to the child after its task (2):\n- parent: also check src/y.ts\n- human: please skip the tests directory`,
	);
});

test("TUI: steering is told apart by the envelope the parent's steers carry, and hc's wrapper is no mark of the parent there", async (t) => {
	const { h, child } = await started(t, "tui");
	await h.call({ action: "steer", name: "review", message: "also check src/y.ts" });
	writeSession(child.sessionDir, [
		user(envelope("task", "Review src/x.ts")),
		assistant("first pass", "stop"),
		user(envelope("steer", "also check src/y.ts", 1)),
		assistant("second pass", "stop"),
		user("typed in the tab by a person"),
		assistant("third pass", "stop"),
		user('<hc from="t1w">typed in the tab, and looks like hc</hc>'),
		assistant("final answer", "stop"),
	]);
	const result = await h.call({ action: "result", name: "review" });
	assert.deepEqual(result.details.verdict?.steering, [
		{ source: "parent", text: "also check src/y.ts", round: 1 },
		{ source: "human", text: "typed in the tab by a person" },
		{ source: "human", text: '<hc from="t1w">typed in the tab, and looks like hc</hc>' },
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

test("a reply that is one line longer than the limit is cut by bytes, not dropped", async (t) => {
	const { h, child } = await started(t, "app");
	const file = writeSession(child.sessionDir, [user("x"), assistant("q".repeat(120_000), "stop")]);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	assert.ok(text.includes("q".repeat(1000)), "the start of the reply is there");
	assert.ok(text.length < 60_000, `text is ${text.length} characters`);
	assert.match(text, /\[Output truncated: showing the first \d+ bytes of a 120000 byte reply\. Full reply in /);
	assert.ok(text.includes(file));
});

for (const [limit, reply] of [
	["lines", "line of output\n".repeat(20_000)],
	["bytes", `${"x".repeat(199)}\n`.repeat(1000)],
] as const) {
	test(`the fence, the steering and the notice count against Pi's limit on ${limit}, so a long reply and the rest still fit`, async (t) => {
		const { h, child } = await started(t, "app");
		// Ten steering messages of about 500 characters: the most a report shows.
		const steering = Array.from({ length: 10 }, (_, index) => [user(`<hc from="t1w">${"n".repeat(480)} ${index}</hc>`), assistant(`reply ${index}`, "stop")]).flat();
		writeSession(child.sessionDir, [user("task"), assistant("first", "stop"), ...steering, assistant(reply, "stop")]);
		const text = (await h.call({ action: "result", name: "review" })).content[0].text;
		assert.ok(Buffer.byteLength(text) <= DEFAULT_MAX_BYTES, `${Buffer.byteLength(text)} bytes`);
		assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES, `${text.split("\n").length} lines`);
		assert.match(text, /\[Output truncated/);
		assert.match(text, /<\/subagent-output>\n\nMessages sent to the child after its task \(10\):/);
	});
}

test("steering messages with line breaks are shown on one line each, so ten of them cannot pass Pi's line limit", async (t) => {
	const { h, child } = await started(t, "app");
	// Ten messages of 500 characters, half of them line breaks: 2,500 lines if shown as typed.
	const typed = Array.from({ length: 10 }, (_, index) => [user(`<hc from="t1w">${"a\n".repeat(250)}${index}</hc>`), assistant(`reply ${index}`, "stop")]).flat();
	writeSession(child.sessionDir, [user("task"), assistant("first", "stop"), ...typed, assistant("a reply\n".repeat(3000), "stop")]);

	const text = (await h.call({ action: "result", name: "review" })).content[0].text;

	assert.ok(text.split("\n").length <= DEFAULT_MAX_LINES, `${text.split("\n").length} lines`);
	assert.ok(Buffer.byteLength(text) <= DEFAULT_MAX_BYTES);
	const shown = text.split("\n").filter((line) => line.startsWith("- parent: "));
	assert.equal(shown.length, 10, "one line for each of the ten");
	assert.ok(shown.every((line) => line.startsWith("- parent: a a a a")), "the line breaks became spaces");
});

test("what a child's error and the host said, with line breaks, is one line too, and cut to its size", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant(undefined, "aborted", { errorMessage: "first line\nsecond line\n".repeat(100) })]);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	const fenced = /<subagent-output name="review">\n([\s\S]*)\n<\/subagent-output>/.exec(text)?.[1] ?? "";
	assert.ok(!fenced.includes("\n"), "one line");
	assert.ok(fenced.startsWith("first line second line first line"));
	assert.ok(fenced.length <= 504, `${fenced.length} characters`);
});

test("a reply that exactly fills what the limit leaves is not cut, notice or no notice", async (t) => {
	const { h, child } = await started(t, "app");
	const reply = "y".repeat(DEFAULT_MAX_BYTES - Buffer.byteLength(`complete: ${labelOf(child)}\n${fenced("review", "")}`));
	writeSession(child.sessionDir, [user("task"), assistant(reply, "stop")]);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	assert.equal(text, `complete: ${labelOf(child)}\n${fenced("review", reply)}`);
	assert.equal(Buffer.byteLength(text), DEFAULT_MAX_BYTES);
});

test("a long error text is cut inside its fence, and the steering messages shown are the last few", async (t) => {
	const { h, child } = await started(t, "app");
	const steers = Array.from({ length: 14 }, (_, index) => [user(`<hc from="t1w">note ${index}</hc>`), assistant(`reply ${index}`, "stop")]).flat();
	writeSession(child.sessionDir, [user("task"), assistant("first", "stop"), ...steers, assistant("x".repeat(1), "length", { errorMessage: "e".repeat(2000) })]);
	const text = (await h.call({ action: "result", name: "review" })).content[0].text;
	assert.equal(text.split("\n")[0], `failed: ${labelOf(child)}: child stopped at its output length limit`);
	const detail = /<subagent-output name="review">\n([\s\S]*)\n<\/subagent-output>/.exec(text)?.[1] ?? "";
	assert.equal(detail.length, 501, "500 characters and an ellipsis");
	assert.ok(detail.endsWith("…"));
	assert.match(text, /Messages sent to the child after its task \(14, the last 10 shown\):/);
	assert.ok(text.includes("note 13") && !text.includes("note 3\n") && !text.includes("note 3 "), "the oldest are the ones left out");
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

test("reading a pending result does not suppress the report that follows", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^pending: review \(id [\w-]+, round \d+\) is still working/);
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	assert.match(h.sent[0].message.content, /complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\ndone/);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 1);
});

test("reading a settled result is the parent's copy: the host saying the child stopped sends no second one, and reading again changes nothing", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round \d+\)/);
	h.hosts.open(gate);
	await until(() => h.waits().length >= 2);
	await untilWaits(h, 2);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round \d+\)/);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 0);
});

test("a read counts as delivered when the transcript has it, not when the tool returns: until then the record says it is not", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	h.holdResults = true;
	await h.call({ action: "result", name: "review" });

	const [before] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([before.status, before.delivered], ["complete", false], "the read is on its way, and the transcript does not have it yet");

	h.landResult();
	const [after] = (await h.call({ action: "list" })).details.children ?? [];
	assert.equal(after.delivered, true);
});

test("a read on its way sends no report beside it, whatever the host says meanwhile", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("done");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	h.holdResults = true;
	await h.call({ action: "result", name: "review" });

	h.hosts.open(gate);
	await until(() => h.waits().length >= 3);
	h.landResult();
	await until(() => h.waits().length >= 5);

	assert.equal(h.sent.length, 0, "the read is the parent's copy, on its way or landed");
});

test("a stopped child's read is judged against its current round: a reply from before a steer it never took in is not the answer", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop")]);
	await h.call({ action: "steer", name: "review", message: "more" });
	await h.call({ action: "stop", name: "review" });

	const early = await h.call({ action: "result", name: "review" });

	assert.equal(early.details.verdict?.status, "pending");
	assert.match(early.content[0].text, /^stopped: review \(id [\w-]+, round 1\) ended without a final reply\./);
	assert.doesNotMatch(early.content[0].text, /first reply/);

	// The child took the steer in before it was stopped: its reply is the round's.
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, new RegExp(`^complete: ${labelOf({ ...child, round: 1 }).replaceAll("(", "\\(").replaceAll(")", "\\)")}\n<subagent-output name="review">\nsecond reply`));
});

test("a stopped child can still be read: its session file holds the result, and the host is not asked", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant("finished before the stop", "stop")]);
	await h.call({ action: "stop", name: "review" });
	const calls = h.hosts.calls().length;
	const result = await h.call({ action: "result", name: "review" });
	assert.equal(h.hosts.calls().length, calls);
	assert.match(result.content[0].text, /^complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nfinished before the stop/);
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
	writeSession(child.sessionDir, [user("task"), assistant("first reply", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("second reply", "stop")]);
	assert.match((await h.call({ action: "result", name: "review" })).content[0].text, /^complete: review \(id [\w-]+, round \d+\)\n<subagent-output name="review">\nsecond reply/);
});

test("a child that errored before a steer is not reported failed again until it has taken the steer in", async (t) => {
	const { h, child } = await started(t, "tui");
	writeSession(child.sessionDir, [user("task"), assistant(undefined, "error", { errorMessage: "overloaded" })]);
	await h.call({ action: "steer", name: "review", message: "try again" });
	assert.equal((await h.call({ action: "result", name: "review" })).details.verdict?.status, "pending");
});
