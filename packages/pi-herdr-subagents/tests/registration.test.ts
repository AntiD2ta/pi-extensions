import assert from "node:assert/strict";
import test from "node:test";

import { harness } from "./harness.ts";

for (const host of ["tui", "app"] as const) {
	test(`${host}: the host gets the subagent tool`, (t) => {
		assert.equal(harness(t, host).tool?.name, "subagent");
	});
}

for (const host of ["t3", "none"] as const) {
	test(`${host}: the host registers no tool`, (t) => {
		assert.equal(harness(t, host).tool, undefined);
	});
}

test("the description says children are visible and steerable, and that results arrive without polling", (t) => {
	const description = harness(t, "app").tool?.description ?? "";
	assert.match(description, /human can see and steer/);
	assert.match(description, /continue independent work or end your turn/);
	assert.match(description, /subagent-result message/);
	assert.match(description, /Never sleep or poll/);
	assert.doesNotMatch(description, /<hc>|call wait|wait \(/, "the blocking wait is gone, and hc no longer types a note");
	assert.ok(description.length < 1500, `description is ${description.length} characters`);
});

test("the description tells that a reply that starts with WAITING: does not wake the parent, and how to have a child use it", (t) => {
	const description = harness(t, "app").tool?.description ?? "";
	assert.match(description, /WAITING:/);
	assert.match(description, /FINAL:/);
	assert.match(description, /without waking you/);
	assert.match(description, /update N/, "and the earlier text about updates is still there");
});

test("the actions are start, result, steer, stop and list, with no wait or timeout", (t) => {
	const parameters = harness(t, "tui").tool?.parameters as { properties: { action: { enum: string[] } } } | undefined;
	assert.deepEqual(parameters?.properties.action.enum, ["start", "result", "steer", "stop", "list"]);
	assert.ok(!("timeoutSec" in (parameters?.properties ?? {})));
});

test("start takes no extensions: a child's come from the profile file alone, and skills are still asked for", (t) => {
	const { tool } = harness(t, "app");
	const parameters = tool?.parameters as { properties: Record<string, unknown> } | undefined;
	assert.ok(!("extensions" in (parameters?.properties ?? {})));
	assert.ok("skills" in (parameters?.properties ?? {}));
	assert.doesNotMatch(tool?.description ?? "", /extensions/);
});

test("list takes an optional all flag, so stopped children can be asked for", (t) => {
	const parameters = harness(t, "app").tool?.parameters as { properties: { all?: { type: string } }; required?: string[] } | undefined;
	assert.equal(parameters?.properties.all?.type, "boolean");
	assert.ok(!parameters?.required?.includes("all"));
});

for (const host of ["t3", "none"] as const) {
	test(`${host}: the host registers no handlers either`, async (t) => {
		const h = harness(t, host);
		await h.start("startup");
		await h.shutdown("quit");
		assert.deepEqual(h.hosts.calls(), []);
		assert.deepEqual(h.guardians(), []);
	});
}
