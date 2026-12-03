import assert from "node:assert/strict";
import test from "node:test";

import { childOf, type Harness, harness, startParams } from "./harness.ts";
import { installFakeHosts } from "./support.ts";

test("a second harness in one test is refused: it would quit after the first one's environment is restored", (t) => {
	harness(t, "app");
	assert.throws(() => harness(t, "tui"), /one harness per test/);
});

test("a harness hands its tests the tool's metadata, never its executor: running it goes through `call`", (t) => {
	assert.deepEqual(Object.keys(harness(t, "app").tool ?? {}).sort(), ["description", "name", "parameters"]);
});

test("a harness runs no host command once its environment is restored", async (t) => {
	// Stands for the real hc and herdr: the PATH that comes back when the harness's test ends has it first.
	const real = installFakeHosts(t);
	let late: Harness | undefined;
	await t.test("a harness whose test has ended", async (inner) => {
		late = harness(inner, "app");
		// A child that outlives Pi is not stopped when the test ends, so a call that stops it later would reach the host.
		childOf(await late.call({ ...startParams, outlive: true }));
	});

	assert.ok(late);
	await assert.rejects(late.call({ action: "stop", name: "review" }), /environment was restored/);
	await assert.rejects(late.start(), /environment was restored/);
	await assert.rejects(late.shutdown("quit"), /environment was restored/);
	assert.deepEqual(real.calls(), []);
});
