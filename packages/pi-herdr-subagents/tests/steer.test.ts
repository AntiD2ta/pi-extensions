import assert from "node:assert/strict";
import { basename } from "node:path";
import test, { type TestContext } from "node:test";

import { envelope } from "../acceptance.ts";
import { childOf, HC_DONE, harness, startParams, untilWaits } from "./harness.ts";
import { assistant, until, user, writeSession } from "./support.ts";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function started(t: TestContext, host: "app" | "tui") {
	const h = harness(t, host);
	const child = childOf(await h.call(startParams));
	return { h, child };
}

test("App: steer sends the text with hc send and records it", async (t) => {
	const { h, child } = await started(t, "app");
	const result = await h.call({ action: "steer", name: "review", message: "also check src/y.ts" });
	assert.deepEqual(h.calls().at(-1), ["hc", "send", "t-review", envelope("steer", "also check src/y.ts", 1)]);
	assert.deepEqual(childOf(result).steers, ["also check src/y.ts"]);
	assert.equal(
		result.content[0].text,
		`Sent to "review" (id ${basename(child.sessionDir)}, round 1). Harness: Herdr App. Model: provider/model. Its next result will arrive as a subagent-result message; do not poll. A report of an earlier round may still arrive, and is superseded by this round's.`,
	);
});

test("TUI: the reply to steer names the harness and the model too", async (t) => {
	const { h } = await started(t, "tui");
	const result = await h.call({ action: "steer", name: "review", message: "more" });
	assert.match(result.content[0].text, /^Sent to "review" \(id [\w-]+, round 1\)\. Harness: Herdr TUI\. Model: provider\/model\. Its next result/);
});

test("TUI: steer prompts the agent", async (t) => {
	const { h, child } = await started(t, "tui");
	await h.call({ action: "steer", name: "review", message: "also check src/y.ts" });
	assert.deepEqual(h.calls().at(-1), ["herdr", "agent", "prompt", child.hostName, envelope("steer", "also check src/y.ts", 1)]);
});

for (const message of ["- one more thing", "--help", "@/etc/passwd", "!rm -rf /", "/new"]) {
	test(`App: a steer that says ${JSON.stringify(message)} reaches the child inside the envelope`, async (t) => {
		const { h } = await started(t, "app");
		await h.call({ action: "steer", name: "review", message });
		assert.deepEqual(h.calls().at(-1), ["hc", "send", "t-review", `<subagent-steer from="parent" round="1">${message}</subagent-steer>`]);
	});

	test(`TUI: a steer that says ${JSON.stringify(message)} reaches the child inside the envelope`, async (t) => {
		const { h, child } = await started(t, "tui");
		await h.call({ action: "steer", name: "review", message });
		assert.deepEqual(h.calls().at(-1), ["herdr", "agent", "prompt", child.hostName, `<subagent-steer from="parent" round="1">${message}</subagent-steer>`]);
	});
}

test("steer starts a new round, and the child is not delivered until it answers", async (t) => {
	const { h, child } = await started(t, "app");
	writeSession(child.sessionDir, [user("x"), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	const [settled] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([settled.status, settled.round, settled.delivered], ["complete", 0, true], "the read is in the transcript");
	const steered = childOf(await h.call({ action: "steer", name: "review", message: "more" }));
	assert.deepEqual([steered.status, steered.round, steered.delivered], ["pending", 1, false]);
});

test("each steer is sent with the round it starts, and a failed one does not use up its round", async (t) => {
	const { h } = await started(t, "app");
	await h.call({ action: "steer", name: "review", message: "one" });
	h.hosts.respond("hc send", { code: 1, stderr: "terminal is blocked" });
	await assert.rejects(h.call({ action: "steer", name: "review", message: "lost" }), /hc send failed/);
	h.hosts.respond("hc send", {});
	await h.call({ action: "steer", name: "review", message: "two" });
	const sends = h.calls().filter((call) => call[1] === "send").map((call) => call[3]);
	assert.deepEqual(sends, [envelope("steer", "one", 1), envelope("steer", "lost", 2), envelope("steer", "two", 2)]);
});

test("a failed send is an error and is not recorded", async (t) => {
	const { h } = await started(t, "app");
	h.hosts.respond("hc send", { code: 1, stderr: "terminal is blocked" });
	await assert.rejects(h.call({ action: "steer", name: "review", message: "more" }), /hc send failed: terminal is blocked/);
	const [listed] = (await h.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([listed.steered, listed.round], [0, 0]);
	// Nothing was recorded either, so a reload brings the child back as it was.
	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	const [again] = (await next.call({ action: "list" })).details.children ?? [];
	assert.deepEqual([again.steered, again.round], [0, 0]);
});

test("steer needs a known name and a message", async (t) => {
	const { h } = await started(t, "app");
	await assert.rejects(h.call({ action: "steer", name: "review" }), /steer requires message/);
	await assert.rejects(h.call({ action: "steer", message: "x" }), /steer requires name/);
	await assert.rejects(h.call({ action: "steer", name: "ghost", message: "x" }), /no child named "ghost"/);
});

test("a steer replaces the monitor with a fresh one instead of adding a second", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("review");
	h.hosts.respond("hc wait|review", { gate, stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	await until(() => h.waits().length === 1);
	const [first] = h.waitPids();
	await h.call({ action: "steer", name: "review", message: "more" });
	await until(() => h.waits().length === 2);
	await until(() => !alive(first));
	assert.equal(h.waitPids().filter(alive).length, 1, "one monitor is waiting, not two");
	writeSession(child.sessionDir, [user("x"), assistant("first", "stop"), user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), assistant("done", "stop")]);
	h.hosts.open(gate);
	await until(() => h.sent.length === 1);
	await untilWaits(h, 2);
	assert.equal(h.sent.length, 1);
});
