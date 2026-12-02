import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { harness } from "./harness.ts";
import { until } from "./support.ts";

const script = fileURLToPath(new URL("./parent-harness.ts", import.meta.url));

/** Run the parent harness as its own process and resolve once it is ready: its child started, or, for `creating`, being started. */
async function startParent(t: TestContext, mode?: "clean" | "reload" | "switch" | "creating") {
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

test("when the parent is killed outright, the detached guardian ends its non-outlive child", async (t) => {
	const h = harness(t, "app");
	const { parent, exited } = await startParent(t);
	assert.deepEqual(h.calls().map((call) => call.slice(0, 2)), [["hc", "run"]]);
	assert.equal(h.guards().length, 1, "the parent left its child with a guardian");

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
	await until(() => h.guards().length === 0);
});

test("after a clean shutdown the guardian stands down: the parent's exit triggers no second cleanup", async (t) => {
	const h = harness(t, "app");
	const { exited } = await startParent(t, "clean");
	await exited;
	await sleep(1200);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
	assert.deepEqual(h.guards(), []);
});

for (const mode of ["reload", "switch"] as const) {
	test(`a hard kill after a ${mode} still ends the child: its guardian outlives the runtime`, async (t) => {
		const h = harness(t, "app");
		const { parent, exited } = await startParent(t, mode);
		assert.deepEqual(h.calls().slice(1), [], "the reload or switch ended nothing");
		assert.equal(h.guards().length, 1);
		const [hostName] = h.guards();
		const [guardian] = h.guardians(hostName);
		assert.ok(guardian, "a guardian is running");

		parent.kill("SIGKILL");
		await exited;
		await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

		assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
		await until(() => h.guards().length === 0);
	});
}

test("App: a parent killed while its terminal is still being made leaves none behind: the guardian finds it by name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { gate: h.hosts.gate("run") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[1] === "run"));
	const [hostName] = h.guards();
	assert.ok(hostName, "a guardian was started before the host was asked for anything");
	assert.equal(h.calls()[0][h.calls()[0].indexOf("--name") + 1], hostName);

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	await until(() => h.guards().length === 0);
});

test("TUI: a parent killed while the tab is still being made leaves nothing it could name: the guardian ends the agent by name", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab create", { gate: h.hosts.gate("tab") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "create"));
	const [hostName] = h.guards();
	assert.ok(hostName, "a guardian was started before the host was asked for anything");

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[2] === "send-keys"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["herdr", "agent", "send-keys", hostName, "ctrl+d"]]);
	await until(() => h.guards().length === 0);
});

test("TUI: a parent killed while the agent is still starting leaves no tab behind: the guardian was told which one", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { gate: h.hosts.gate("start") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "start"));
	const [hostName] = h.guards();
	assert.ok(hostName);

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[2] === "close"), 60_000);

	assert.deepEqual(h.calls().slice(2), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await until(() => h.guards().length === 0);
});
