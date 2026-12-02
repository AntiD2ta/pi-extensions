import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { harness } from "./harness.ts";
import { until } from "./support.ts";

const script = fileURLToPath(new URL("./parent-harness.ts", import.meta.url));

/** Run the parent harness as its own process and resolve once it has started its child. */
async function startParent(t: TestContext, mode?: "clean" | "reload" | "switch") {
	const parent = spawn(process.execPath, ["--experimental-strip-types", script, "orphan", ...(mode ? [mode] : [])], { stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
	t.after(() => {
		parent.kill("SIGKILL");
	});
	let output = "";
	parent.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	await until(() => output.includes("ready"), 60_000);
	return { parent, exited };
}

test("when the parent is killed outright, the detached watcher ends its non-outlive children", async (t) => {
	const h = harness(t, "app");
	const { parent, exited } = await startParent(t);
	assert.deepEqual(h.calls().map((call) => call.slice(0, 2)), [["hc", "run"]]);
	assert.equal(h.stateFiles().length, 1, "the parent left its child on the watcher's list");

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
	await until(() => h.stateFiles().length === 0);
});

test("after a clean shutdown the watcher stands down: the parent's exit triggers no second cleanup", async (t) => {
	const h = harness(t, "app");
	const { exited } = await startParent(t, "clean");
	await exited;
	await sleep(4500);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
	assert.deepEqual(h.stateFiles(), []);
});

for (const mode of ["reload", "switch"] as const) {
	test(`a hard kill after a ${mode} still ends the child: the watcher's list outlives the runtime`, async (t) => {
		const h = harness(t, "app");
		const { parent, exited } = await startParent(t, mode);
		assert.deepEqual(h.calls().slice(1), [], "the reload or switch ended nothing");
		assert.equal(h.stateFiles().length, 1);

		parent.kill("SIGKILL");
		await exited;
		await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

		assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
		await until(() => h.stateFiles().length === 0);
	});
}
