import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { watch, writeWatchState } from "../watcher.ts";
import { installFakeHosts, tempDir } from "./support.ts";

const appChild = { host: "app", name: "review", hostName: "review-1a2b3c", address: "t-review" } as const;
const tuiChild = { host: "tui", name: "fix", hostName: "fix-4d5e6f", tabId: "w1:t-fix", paneId: "w1:p-fix" } as const;

/** A process that stands in for the parent Pi, alive until the test kills it. */
function fakeParent(t: TestContext): { pid: number; exited: Promise<void>; kill(): void } {
	const proc: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
	const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
	t.after(() => {
		proc.kill("SIGKILL");
	});
	if (proc.pid === undefined) throw new Error("fake parent did not start");
	return { pid: proc.pid, exited, kill: () => proc.kill("SIGKILL") };
}

test("when the parent is gone the watcher cleans up every listed child, then removes its state file", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild, tuiChild] });
	const parent = fakeParent(t);

	const finished = watch(parent.pid, stateFile, undefined, 20);
	await sleep(100);
	assert.deepEqual(hosts.calls(), [], "nothing is touched while the parent lives");
	parent.kill();
	await finished;

	// Children are cleaned in parallel; each child's own commands keep their order.
	const calls = hosts.calls();
	assert.deepEqual(calls.filter((call) => call[0] === "hc"), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	assert.deepEqual(calls.filter((call) => call[0] === "herdr"), [["herdr", "agent", "send-keys", "fix-4d5e6f", "ctrl+d"], ["herdr", "tab", "close", "w1:t-fix"]]);
	assert.equal(existsSync(stateFile), false);
});

test("a deleted state file ends the watcher without any cleanup, even after the parent is gone", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild] });
	const parent = fakeParent(t);

	const finished = watch(parent.pid, stateFile, undefined, 20);
	await sleep(60);
	rmSync(stateFile);
	parent.kill();
	await finished;
	assert.deepEqual(hosts.calls(), []);
});

test("a state file with no children ends the watcher without any cleanup, even while the parent lives", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [] });
	const parent = fakeParent(t);

	await Promise.race([watch(parent.pid, stateFile, undefined, 20), sleep(1000).then(() => assert.fail("the watcher kept polling an empty state file"))]);
	assert.deepEqual(hosts.calls(), []);
});

test("a parent that exists but cannot be signalled still counts as alive", async (t) => {
	// Signalling pid 1 gives EPERM for a normal user, and plain success for root.
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild] });
	const finished = watch(1, stateFile, undefined, 20);
	await sleep(150);
	rmSync(stateFile);
	await finished;
	assert.deepEqual(hosts.calls(), []);
});

test("a missing or unreadable state file ends the watcher", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	const parent = fakeParent(t);
	await watch(parent.pid, join(dir, "missing.json"), undefined, 20);
	writeFileSync(join(dir, "broken.json"), "{not json");
	await watch(parent.pid, join(dir, "broken.json"), undefined, 20);
	assert.deepEqual(hosts.calls(), []);
});

test("the script polls on its own: a killed parent gets its children cleaned within a few seconds", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild], token: "t1" });
	const parent = fakeParent(t);
	const script = fileURLToPath(new URL("../watcher.ts", import.meta.url));
	const watcher = spawn(process.execPath, ["--experimental-strip-types", script, String(parent.pid), stateFile, "t1"], { stdio: "ignore" });
	const exited = new Promise<number | null>((resolve) => watcher.once("exit", (code) => resolve(code)));
	t.after(() => {
		watcher.kill("SIGKILL");
	});

	// Long enough for the watcher to start and make its first check with the parent alive, so that the kill is
	// noticed by a later poll and not by the first look.
	await sleep(3000);
	assert.deepEqual(hosts.calls(), []);
	parent.kill();
	assert.equal(await exited, 0);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	assert.equal(existsSync(stateFile), false);
});

test("a child that cannot be removed the first time stays on the list and is tried again", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild] });
	hosts.respond("hc rm", [{ code: 1, stderr: "the terminal is still running" }, {}]);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;

	await watch(parent.pid, stateFile, undefined, 5);

	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"], ["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	assert.equal(existsSync(stateFile), false);
});

test("the watcher tries a few times and then gives up, so it never runs forever", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { children: [appChild] });
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;

	await watch(parent.pid, stateFile, undefined, 1);

	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 5);
	assert.equal(existsSync(stateFile), false);
});

test("a watcher whose token is not the file's has been replaced, so it ends without touching a child", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { token: "new", children: [appChild] });
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;

	await watch(parent.pid, stateFile, "old", 5);

	assert.deepEqual(hosts.calls(), []);
	assert.equal(existsSync(stateFile), true, "the newer watcher still has its list");
});

test("importing the watcher never throws, even when argv[1] is no real file, as in a compiled Pi", async (t) => {
	const script = fileURLToPath(new URL("../watcher.ts", import.meta.url));
	const run = spawn(
		process.execPath,
		["--experimental-strip-types", "--input-type=module", "-e", `process.argv[1] = "/$bunfs/root/pi"; await import(${JSON.stringify(script)}); console.log("imported");`],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	t.after(() => {
		run.kill("SIGKILL");
	});
	let out = "";
	let err = "";
	run.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
	run.stderr.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
	const code = await new Promise<number | null>((resolve) => run.once("exit", resolve));
	assert.equal(code, 0, err);
	assert.match(out, /imported/);
});
