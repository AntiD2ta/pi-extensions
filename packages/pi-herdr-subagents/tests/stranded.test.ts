import assert from "node:assert/strict";
import test from "node:test";

import { type Guard, guardFile, writeGuard } from "../guardian.ts";
import { childOf, harness, startParams } from "./harness.ts";
import { until } from "./support.ts";

/** What a guardian leaves when it gave up: the guard file stays, with a note of what the host last said. */
const stranded = (hostName: string, extra: Partial<Guard> = {}): Guard => ({
	host: "app",
	name: "ghost",
	hostName,
	address: "t-ghost",
	owner: { pid: 2 ** 22 },
	guardian: { id: "gone" },
	gaveUp: { at: Date.parse("2026-01-02T03:04:05Z"), warnings: ["hc rm failed: the terminal is still running"] },
	...extra,
});

test("a child whose guardian gave up is reported at the next session start, with where it is and what the host said, and only once", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.start("startup");

	assert.equal(h.sent.length, 1);
	const { message } = h.sent[0];
	assert.equal(message.customType, "subagent-result");
	assert.equal(message.display, true);
	assert.match(message.content, /^Subagent report \(automatic, not from the user\)/);
	assert.match(message.content, /stranded: ghost \(host name ghost-aaaaaa\) is still on App terminal t-ghost/);
	assert.match(message.content, /Its guardian gave up on 2026-01-02T03:04:05\.000Z/);
	assert.match(message.content, /hc rm failed: the terminal is still running/);
	assert.match(message.content, /hc kill t-ghost, then hc rm t-ghost/);
	assert.deepEqual(h.guards(), [], "it is let go once the parent has been told");

	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	assert.equal(next.sent.length, 0, "the next session has nothing to report");
});

test("a TUI child is reported with its tab, or with its label when the tab was never known", async (t) => {
	const h = harness(t, "tui");
	writeGuard(guardFile("fix-bbbbbb"), stranded("fix-bbbbbb", { host: "tui", name: "fix", address: undefined, tabId: "w1:t-fix", paneId: "w1:p-fix" }));
	writeGuard(guardFile("lost-cccccc"), stranded("lost-cccccc", { host: "tui", name: "lost", address: undefined }));

	await h.start("startup");

	assert.equal(h.sent.length, 1, "both are in one message");
	const { content } = h.sent[0].message;
	assert.match(content, /stranded: fix \(host name fix-bbbbbb\) is still on Herdr tab w1:t-fix\./);
	assert.match(content, /herdr tab close w1:t-fix/);
	assert.match(content, /stranded: lost \(host name lost-cccccc\) is still on a Herdr tab labelled lost-cccccc\./);
	assert.match(content, /herdr tab list, then herdr tab close/);
	assert.deepEqual(h.guards(), []);
});

test("a quit reports them too, without waking the parent, because the session is ending", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.shutdown("quit");

	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].message.content, /stranded: ghost \(host name ghost-aaaaaa\)/);
	assert.equal(h.sent[0].options, undefined);
	assert.deepEqual(h.guards(), []);
});

test("a reload or a switch reports nothing: only a quit and a session start do", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.shutdown("reload");

	assert.equal(h.sent.length, 0);
	assert.deepEqual(h.guards(), ["ghost-aaaaaa"]);
});

test("a child that this session adopts is guarded again instead of being reported as stranded", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	// While Pi was away, the guardian of the child gave up.
	writeGuard(guardFile(child.hostName), stranded(child.hostName, { name: "review", address: "t-review" }));

	const next = h.load();
	await next.start("reload");

	assert.equal(next.sent.length, 0, "the host still has it, so it is the session's child again");
	assert.deepEqual(h.guards(), [child.hostName]);
	await until(() => h.guardians(child.hostName).length === 1);
});

test("the report names at most six children, and the rest wait for the next time", async (t) => {
	const h = harness(t, "app");
	for (let index = 0; index < 8; index++) writeGuard(guardFile(`ghost${index}-aaaaaa`), stranded(`ghost${index}-aaaaaa`, { name: `ghost${index}` }));

	await h.start("startup");

	assert.equal(h.sent.length, 1);
	assert.equal((h.sent[0].message.content.match(/^stranded: /gm) ?? []).length, 6);
	assert.match(h.sent[0].message.content, /2 more children are stranded, and are reported at the next session start or quit/);
	assert.equal(h.guards().length, 2);
});

test("a guard that has not given up is no stranded child", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa", { gaveUp: undefined }));

	await h.start("startup");

	assert.equal(h.sent.length, 0);
	assert.deepEqual(h.guards(), ["ghost-aaaaaa"]);
});
