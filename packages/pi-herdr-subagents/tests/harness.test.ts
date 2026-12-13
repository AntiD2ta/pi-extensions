import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";

import { childOf, type Harness, harness, quitAll, type Runtime, startParams, withoutNode } from "./harness.ts";
import { installFakeHosts, setEnv, tempDir } from "./support.ts";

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

test("a harness without a node starts no guardian, whichever node the machine has on PATH", async (t) => {
	const h = harness(t, "app");
	// A machine with a working node on PATH: a link to the node that runs this test stands for it, first on PATH, so only the fake node can stop it.
	const bin = tempDir(t, "herdr-subagents-bin-");
	symlinkSync(process.execPath, join(bin, "node"));
	setEnv(t, { PATH: `${bin}${delimiter}${process.env.PATH}` });
	withoutNode(t, h);

	await assert.rejects(h.call(startParams), /cannot guard "review" \(review-[0-9a-f]{16}\): its guardian could not be started with node \(exit 9\)/);

	assert.deepEqual(h.calls(), [], "the host was asked nothing, so nothing was made");
	assert.deepEqual(h.guardians(), []);
});

/** Stands for a runtime: its quit is held until `letGo`, when `held`, and `quit` lists the runtimes that were asked to quit, in order. */
function runtimes() {
	const quit: string[] = [];
	const releases: Array<() => void> = [];
	const runtime = (name: string, held = false) =>
		({
			shutdown: () => {
				quit.push(name);
				return held ? new Promise<void>((resolve) => releases.push(resolve)) : Promise.resolve();
			},
		}) as unknown as Runtime;
	return { quit, runtime, letGo: () => releases.forEach((release) => release()) };
}

test("a quit that is held up fails the teardown, after what holds it is let go, and the runtimes after it still quit", async () => {
	const { quit, runtime, letGo } = runtimes();
	const done = runtime("done");
	let released = false;

	// The bound is short, and `release` lets the held quit end.
	await assert.rejects(
		quitAll([done, runtime("stuck", true), runtime("next")], new Map([[done, Promise.resolve()]]), () => {
			released = true;
			letGo();
		}, 1000),
		/not met in time/,
	);

	assert.deepEqual(quit, ["stuck", "next"], "the one that quit already is left alone, and the one after the held one quits too");
	assert.equal(released, true, "what held the quit was let go");
});

test("a quit that the test began and that is still held when the test ends is waited for, not skipped: it ends inside the teardown, and fails it", async () => {
	const { quit, runtime, letGo } = runtimes();
	const stuck = runtime("stuck", true);
	let ended = false;
	// The test asked it to quit, and it never settled, so the test failed on its own bound.
	const begun = stuck.shutdown("quit").then(() => {
		ended = true;
	});

	await assert.rejects(quitAll([stuck, runtime("next")], new Map([[stuck, begun]]), letGo, 1000), /not met in time/);

	assert.equal(ended, true, "the quit was over when the teardown was, so nothing of it runs once the environment is back");
	assert.deepEqual(quit, ["stuck", "next"], "it was not asked to quit a second time, and the runtime after it quit");
});

test("a quit that stays held after what holds it is let go fails the teardown, and its failure is reported with the first one", async () => {
	const never = { shutdown: () => new Promise<void>(() => {}) } as unknown as Runtime;

	const error = await quitAll([never], new Map(), () => {}, 100).then(
		() => assert.fail("the teardown passed"),
		(failure: unknown) => failure,
	);

	assert.ok(error instanceof AggregateError, "one failure for the wait, and one for the wait after it was let go");
	assert.equal(error.errors.length, 2);
});

test("a quit the test began, and saw fail, does not fail the teardown a second time", async () => {
	const { runtime } = runtimes();
	const broken = runtime("broken");
	const seen = Promise.reject(new Error("the quit failed, and the test saw it"));
	await assert.rejects(seen, /the quit failed/);

	await quitAll([broken], new Map([[broken, seen]]), () => {}, 1000);
});
