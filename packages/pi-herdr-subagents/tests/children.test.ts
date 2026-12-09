import assert from "node:assert/strict";
import test from "node:test";

import { CHILD_ENTRY, type Child, restoreChildren } from "../children.ts";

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
