import assert from "node:assert/strict";
import test from "node:test";

import { childOf, type Harness, harness, quitAll, type Runtime, startParams } from "./harness.ts";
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

test("a quit that is held up fails the teardown, after what holds it is let go, and the runtimes after it still quit", async () => {
	const quit: string[] = [];
	let letGo: (() => void) | undefined;
	let ended = false;
	const runtime = (name: string, held = false) =>
		({
			shutdown: () => {
				quit.push(name);
				return held
					? new Promise<void>((resolve) => {
							letGo = () => {
								ended = true;
								resolve();
							};
						})
					: Promise.resolve();
			},
		}) as unknown as Runtime;
	const done = runtime("done");

	// The bound is short, and `release` lets the held quit end.
	await assert.rejects(
		quitAll([done, runtime("stuck", true), runtime("next")], new Set([done]), () => letGo?.(), 200),
		/not met in time/,
	);

	assert.deepEqual(quit, ["stuck", "next"], "the one that quit already is left alone, and the one after the held one quits too");
	assert.equal(ended, true, "what held the quit was let go");
});
