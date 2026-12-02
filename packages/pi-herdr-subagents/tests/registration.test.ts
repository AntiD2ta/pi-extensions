import assert from "node:assert/strict";
import test from "node:test";

import { harness } from "./harness.ts";

test("Herdr TUI and the App each get the subagent tool", (t) => {
	for (const host of ["tui", "app"] as const) {
		const tool = harness(t, host).tool;
		assert.equal(tool?.name, "subagent", host);
	}
});

test("T3 and unknown hosts register no tool", (t) => {
	assert.equal(harness(t, "t3").tool, undefined);
	assert.equal(harness(t, "none").tool, undefined);
});

test("the description says children are visible and steerable, and that results arrive without polling", (t) => {
	const description = harness(t, "app").tool?.description ?? "";
	assert.match(description, /human can see and steer/);
	assert.match(description, /continue independent work or end your turn/);
	assert.match(description, /subagent-result message/);
	assert.match(description, /Never sleep or poll/);
	assert.doesNotMatch(description, /<hc>|call wait|wait \(/, "the blocking wait is gone, and hc no longer types a note");
	assert.ok(description.length < 1500, `description is ${description.length} characters`);
});

test("the actions are start, result, steer, stop and list, with no wait or timeout", (t) => {
	const parameters = harness(t, "tui").tool?.parameters as { properties: { action: { enum: string[] } } } | undefined;
	assert.deepEqual(parameters?.properties.action.enum, ["start", "result", "steer", "stop", "list"]);
	assert.ok(!("timeoutSec" in (parameters?.properties ?? {})));
});

test("start takes no extensions: a child's come from the profile file alone, and skills are still asked for", (t) => {
	const parameters = harness(t, "app").tool?.parameters as { properties: Record<string, unknown> } | undefined;
	assert.ok(!("extensions" in (parameters?.properties ?? {})));
	assert.ok("skills" in (parameters?.properties ?? {}));
	assert.doesNotMatch(harness(t, "tui").tool?.description ?? "", /extensions/);
});

test("list takes an optional all flag, so stopped children can be asked for", (t) => {
	const parameters = harness(t, "app").tool?.parameters as { properties: { all?: { type: string } }; required?: string[] } | undefined;
	assert.equal(parameters?.properties.all?.type, "boolean");
	assert.ok(!parameters?.required?.includes("all"));
});

test("t3 and unknown hosts register no handlers either", async (t) => {
	for (const host of ["t3", "none"] as const) {
		const h = harness(t, host);
		await h.start("startup");
		await h.shutdown("quit");
		assert.deepEqual(h.hosts.calls(), []);
		assert.deepEqual(h.guards(), []);
	}
});
