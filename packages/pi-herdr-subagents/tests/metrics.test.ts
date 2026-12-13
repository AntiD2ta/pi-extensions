import assert from "node:assert/strict";
import test from "node:test";

import { envelope } from "../acceptance.ts";
import { CHILD_ENTRY } from "../children.ts";
import { childOf, HC_BLOCKED, HC_DONE, harness, hcExited, startParams } from "./harness.ts";
import { assistant, at, metered, meteredCost, spent, until, usage, user, writeSession } from "./support.ts";

test("a child records the model it was asked for and when it was launched", async (t) => {
	const h = harness(t, "app");
	const before = Date.now();
	const child = childOf(await h.call(startParams));
	const after = Date.now();

	assert.equal(child.model, "provider/model");
	assert.ok(child.startedAt !== undefined && child.startedAt >= before && child.startedAt <= after, `launched at ${child.startedAt}, between ${before} and ${after}`);
	assert.deepEqual([h.session.children()[0][1].model, h.session.children()[0][1].startedAt], [child.model, child.startedAt], "and the session keeps both");
});

test("a report carries how long the round ran, what the session cost and the model that wrote the reply, and its verdict does not repeat them", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, metered(child.startedAt ?? 0));
	await until(() => h.sent.length === 1);

	const [result] = h.sent[0].message.details.results;
	assert.deepEqual(result.metrics, { durationMs: 90_000, cost: meteredCost, model: "anthropic/claude-b" }, "the session holds token counts, and the report none");
	assert.ok(!("metrics" in result.verdict) && !("text" in result.verdict), "a verdict in details stays as it was: no copy of the numbers, and no reply");
	assert.ok(!JSON.stringify(h.sent[0].message.details).includes("no findings at all"), "the reply is not in details");
});

test("a session that holds no cost leaves it unknown, and the model asked for stands in for the one it does not name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call({ ...startParams, model: "asked/for" }));
	writeSession(child.sessionDir, [user("task"), at(assistant("done", "stop"), (child.startedAt ?? 0) + 5_000)]);
	await until(() => h.sent.length === 1);

	const { metrics } = h.sent[0].message.details.results[0];
	assert.deepEqual(metrics, { durationMs: 5_000, model: "asked/for" });
	assert.ok(!("cost" in (metrics ?? {})), "nothing is not zero");
});

test("a steered round ran from its steer, not from the launch", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	const first = at(assistant("first", "stop", spent("anthropic", "claude-a", usage(100, 20, 0.5))), (child.startedAt ?? 0) + 60_000);
	writeSession(child.sessionDir, [user("task"), first]);
	await until(() => h.sent.length === 1);
	assert.equal(h.sent[0].message.details.results[0].metrics?.durationMs, 60_000);

	const steered = childOf(await h.call({ action: "steer", name: "review", message: "more" }));
	const second = at(assistant("second", "stop", spent("anthropic", "claude-a", usage(50, 5, 0.25))), (steered.steerAt ?? 0) + 5_000);
	writeSession(child.sessionDir, [user("task"), first, user(`<hc from="t1w">${envelope("steer", "more", 1)}</hc>`), second]);
	await until(() => h.sent.length === 2);

	const { metrics } = h.sent[1].message.details.results[0];
	assert.equal(metrics?.durationMs, 5_000, "the round, and not the child's age");
	assert.equal(metrics?.cost, 0.75, "the cost is the session's, whatever the round");
});

test("a failure with no reply runs to when the report was made, and keeps what the session had cost", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: hcExited(1) });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), at(assistant(undefined, "toolUse", spent("anthropic", "claude-a", usage(100, 20, 0.5))), (child.startedAt ?? 0) + 1_000)]);
	const before = Date.now();
	await until(() => h.sent.length === 1);
	const after = Date.now();

	const [result] = h.sent[0].message.details.results;
	assert.equal(result.verdict.status, "failed");
	const ran = result.metrics?.durationMs ?? -1;
	assert.ok(ran >= before - (child.startedAt ?? 0) && ran <= after - (child.startedAt ?? 0), `${ran} ms, from the launch to a report made between ${before} and ${after}`);
	assert.equal(result.metrics?.cost, 0.5);
	assert.equal(result.metrics?.model, "anthropic/claude-a");
});

test("a notice carries the same numbers: the round so far, and what the session had cost", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc wait|review", { stdout: HC_BLOCKED });
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("task"), at(assistant(undefined, "toolUse", spent("anthropic", "claude-a", usage(100, 20, 0.5))), (child.startedAt ?? 0) + 1_000)]);
	const before = Date.now();
	await until(() => h.sent.length === 1);
	const after = Date.now();

	const [notice] = h.sent[0].message.details.results;
	assert.equal(notice.notice, "blocked");
	const ran = notice.metrics?.durationMs ?? -1;
	assert.ok(ran >= before - (child.startedAt ?? 0) && ran <= after - (child.startedAt ?? 0), `${ran} ms`);
	assert.equal(notice.metrics?.cost, 0.5);
});

test("a child that was steered, whose session lacks the steer, and that the host lost, fails with what its session had cost", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	const steered = childOf(await h.call({ action: "steer", name: "review", message: "more" }));
	// The reply is the first round's: written before the steer, which the child never took in.
	writeSession(child.sessionDir, [user("task"), at(assistant("first", "stop", spent("anthropic", "claude-a", usage(100, 20, 0.5))), (steered.steerAt ?? 0) - 1_000)]);
	await h.shutdown("reload");
	h.hosts.respond("hc get", { code: 3, stderr: "no such terminal\n" });

	const next = h.load();
	await next.start("reload");
	await until(() => next.sent.length === 1);

	const [result] = next.sent[0].message.details.results;
	assert.equal(result.verdict.status, "failed");
	assert.equal(result.metrics?.cost, 0.5, "the pending verdict that was rebuilt kept it");
	assert.equal(result.metrics?.model, "anthropic/claude-a");
});

test("a record from before the launch was kept has no duration for its first round, and everything else is as for any report", async (t) => {
	const h = harness(t, "app");
	await h.start();
	h.hosts.respond("hc wait|review", { stdout: HC_DONE });
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	for (const entry of h.session.entries) {
		if (entry.customType === CHILD_ENTRY) delete (entry.data as { child: Record<string, unknown> }).child.startedAt;
	}
	writeSession(child.sessionDir, metered(child.startedAt ?? 0));

	const next = h.load();
	await next.startRun();
	await next.start("reload");
	await next.endRun();

	assert.equal(next.sent.length, 1);
	assert.deepEqual(next.sent[0].message.details.results[0].metrics, { cost: meteredCost, model: "anthropic/claude-b" });
});

test("what result returns holds the verdict as it did before the metrics: no reply, and no numbers of the session", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, metered(child.startedAt ?? 0));

	const { details } = await h.call({ action: "result", name: "review" });

	assert.equal(details.verdict?.status, "complete");
	assert.ok(details.verdict && !("metrics" in details.verdict) && !("text" in details.verdict));
});
