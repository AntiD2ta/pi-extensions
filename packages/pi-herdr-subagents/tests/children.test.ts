import assert from "node:assert/strict";
import test from "node:test";

import { CHILD_ENTRY, type Child, restoreChildren, restoreReports } from "../children.ts";

const child = (overrides: Partial<Child> & { name: string }): Child => ({
	host: "app",
	hostName: `${overrides.name}-1a2b3c`,
	session: "s1",
	address: `t-${overrides.name}`,
	cwd: "/work",
	sessionDir: `/agent/subagents/s1/${overrides.name}-AbCdEf`,
	outlive: false,
	tools: ["read"],
	status: "pending",
	steers: [],
	round: 0,
	delivered: false,
	...overrides,
});

const entry = (event: string, record: unknown) => ({ type: "custom", customType: CHILD_ENTRY, data: { event, child: record } });

test("children are told apart by their session dir, so two with one name both come back", () => {
	const restored = restoreChildren([
		entry("start", child({ name: "review", sessionDir: "/agent/subagents/s1/review-first" })),
		entry("stop", child({ name: "review", sessionDir: "/agent/subagents/s1/review-first", status: "stopped" })),
		entry("start", child({ name: "review", sessionDir: "/agent/subagents/s1/review-second" })),
	]);
	assert.deepEqual(restored.map((record) => [record.sessionDir, record.status]), [
		["/agent/subagents/s1/review-first", "stopped"],
		["/agent/subagents/s1/review-second", "pending"],
	]);
});

test("the host name, the owning session and the time of the last steer come back", () => {
	const [restored] = restoreChildren([entry("steer", child({ name: "a", session: "s1", steerAt: 1234, steers: ["more"], round: 1 }))]);
	assert.deepEqual([restored.hostName, restored.session, restored.steerAt], ["a-1a2b3c", "s1", 1234]);
});

test("the reply a round's report carries, and how many updates of it were reported, come back, and a record with neither is still one", () => {
	const [updated, plain] = restoreChildren([entry("report", child({ name: "a", repliedAt: 1234, updates: 2 })), entry("start", child({ name: "b" }))]);
	assert.deepEqual([updated.repliedAt, updated.updates], [1234, 2]);
	assert.deepEqual([plain.repliedAt, plain.updates], [undefined, undefined]);
});

test("the model the child was asked for and when it was launched come back, and a record with neither is still one", () => {
	const [launched, plain, odd] = restoreChildren([
		entry("start", child({ name: "a", model: "provider/model", startedAt: 1234 })),
		entry("start", child({ name: "b" })),
		entry("start", { ...child({ name: "c" }), model: 7, startedAt: "soon" }),
	]);
	assert.deepEqual([launched.model, launched.startedAt], ["provider/model", 1234]);
	assert.deepEqual([plain.model, plain.startedAt], [undefined, undefined]);
	assert.deepEqual([odd.name, odd.model, odd.startedAt], ["c", undefined, undefined], "a field of the wrong type is left out, and the record is kept");
});

// Records written before the current fields existed are not migrated, because nothing shipped with them.
const legacy: Array<[string, Record<string, unknown>]> = [
	["a host name", { hostName: undefined }],
	["an owning session", { session: undefined }],
	["the time of the last steer, though steers were sent", { steers: ["more"], round: 1, steerAt: undefined }],
];

for (const [lacks, change] of legacy) {
	test(`a record that lacks ${lacks} is skipped, not given a stand-in`, () => {
		assert.deepEqual(restoreChildren([entry("start", { ...child({ name: "old" }), ...change })]), []);
	});
}

test("a record with no steers needs no time of a last steer", () => {
	assert.deepEqual(restoreChildren([entry("start", child({ name: "a" }))]).map((record) => record.steerAt), [undefined]);
});

test("the last snapshot of each child wins, in the order the entries were appended", () => {
	const restored = restoreChildren([
		entry("start", child({ name: "a" })),
		entry("start", child({ name: "b" })),
		entry("steer", child({ name: "a", steers: ["more"], steerAt: 1234, round: 1 })),
		entry("stop", child({ name: "b", status: "stopped" })),
	]);
	assert.deepEqual(restored.map((record) => [record.name, record.status, record.round, record.steers]), [
		["a", "pending", 1, ["more"]],
		["b", "stopped", 0, []],
	]);
});

test("the host ids survive, and a child may have none of them", () => {
	const [tui] = restoreChildren([entry("start", child({ name: "a", host: "tui", address: undefined, tabId: "w1:t1", paneId: "w1:p1", workspaceId: "w1" }))]);
	assert.deepEqual([tui.host, tui.address, tui.tabId, tui.paneId, tui.workspaceId], ["tui", undefined, "w1:t1", "w1:p1", "w1"]);
	const [app] = restoreChildren([entry("start", child({ name: "b" }))]);
	assert.equal(app.workspaceId, undefined);
});

test("entries that are not child snapshots are skipped", () => {
	const good = child({ name: "a" });
	assert.deepEqual(
		restoreChildren([
			null,
			"text",
			{ type: "message", message: {} },
			{ type: "custom", customType: "other", data: { event: "start", child: good } },
			{ type: "custom", customType: CHILD_ENTRY },
			{ type: "custom", customType: CHILD_ENTRY, data: "nope" },
			entry("start", good),
		]).map((record) => record.name),
		["a"],
	);
});

const broken: Array<[string, Record<string, unknown>]> = [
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

for (const [field, change] of broken) {
	test(`a snapshot with a bad ${field} is skipped`, () => {
		assert.deepEqual(restoreChildren([entry("start", { ...child({ name: "a" }), ...change })]), []);
	});
}

test("a notice is restored when it is one the monitor can send, and ignored otherwise", () => {
	const kinds = restoreChildren([
		entry("notice", child({ name: "a", notice: "blocked" })),
		entry("notice", child({ name: "b", notice: "error" })),
		entry("notice", { ...child({ name: "c" }), notice: "weird" }),
		entry("start", child({ name: "d" })),
	]).map((record) => [record.name, record.notice]);
	assert.deepEqual(kinds, [["a", "blocked"], ["b", "error"], ["c", undefined], ["d", undefined]]);
});

const kept = (report: unknown) => ({ type: "custom", customType: CHILD_ENTRY, data: { event: "report", child: child({ name: "a" }), report } });
const verdict = { status: "complete", steering: [] };

test("the metrics a report was made with come back with it, and a report kept by an earlier version has none", () => {
	const metrics = { durationMs: 60_000, cost: 0.25, model: "anthropic/claude-a" };
	assert.deepEqual(restoreReports([kept({ round: 1, steered: 1, verdict, metrics })]).get("/agent/subagents/s1/a-AbCdEf")?.metrics, metrics);
	const zeros = { durationMs: 0, cost: 0 };
	assert.deepEqual(restoreReports([kept({ round: 1, steered: 1, verdict, metrics: zeros })]).get("/agent/subagents/s1/a-AbCdEf")?.metrics, zeros, "a zero is a number, and is not left out");
	const before = restoreReports([kept({ round: 1, steered: 1, verdict })]).get("/agent/subagents/s1/a-AbCdEf");
	assert.equal(before?.round, 1, "it is still a report");
	assert.ok(before && !("metrics" in before));
});

test("what is wrong in the metrics of a kept report is left out, not taken as zero, and the report is kept", () => {
	const wrong = { durationMs: "soon", cost: "free", model: 7 };
	assert.deepEqual(restoreReports([kept({ round: 1, steered: 0, verdict, metrics: wrong })]).get("/agent/subagents/s1/a-AbCdEf")?.metrics, {});
	assert.deepEqual(restoreReports([kept({ round: 1, steered: 0, verdict, metrics: { ...wrong, cost: 0.25 } })]).get("/agent/subagents/s1/a-AbCdEf")?.metrics, { cost: 0.25 }, "each field stands on its own");
	assert.ok(!("metrics" in (restoreReports([kept({ round: 1, steered: 0, verdict, metrics: "many" })]).get("/agent/subagents/s1/a-AbCdEf") ?? {})));
});
