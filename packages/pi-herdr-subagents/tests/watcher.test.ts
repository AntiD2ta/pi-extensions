import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { readWatchState, sweep, watch, writeWatchState } from "../watcher.ts";
import { installFakeHosts, tempDir, until } from "./support.ts";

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

/** A process that has ended, so its pid is not a live process's. */
async function deadPid(): Promise<number> {
	const proc = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await new Promise((resolve) => proc.once("exit", resolve));
	if (proc.pid === undefined) throw new Error("process did not start");
	return proc.pid;
}

test("the watcher tries a few times and then stops, keeping in its state file the children it could not remove", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { owner: "pi-1", watcher: 4242, token: "mine", children: [appChild, tuiChild] });
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;

	await watch(parent.pid, stateFile, "mine", 1);

	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 5, "five tries, and no more");
	assert.deepEqual(readWatchState(stateFile), { owner: "pi-1", watcher: undefined, token: "mine", children: [appChild] }, "the one it removed is off the list, and no watcher serves the file any more");
});

test("a state file that another watcher took over during the cleanup is left as it is, whatever became of the children", async (t) => {
	for (const answer of [{}, { code: 1, stderr: "the terminal is still running" }]) {
		const hosts = installFakeHosts(t);
		const stateFile = join(tempDir(t), "watch.json");
		writeWatchState(stateFile, { owner: "pi-1", token: "old", children: [appChild] });
		const gate = hosts.gate("rm");
		hosts.respond("hc rm", { gate, ...answer });
		const parent = fakeParent(t);
		parent.kill();
		await parent.exited;

		const finished = watch(parent.pid, stateFile, "old", 1);
		await until(() => hosts.calls().some((call) => call[1] === "rm"));
		// A process that took the same pid has started its own watcher and written its own list.
		const replacement = { owner: "pi-2", token: "new", watcher: 7, children: [tuiChild] };
		writeWatchState(stateFile, replacement);
		hosts.open(gate);
		await finished;

		assert.deepEqual(readWatchState(stateFile), replacement, JSON.stringify(answer));
	}
});

test("a new watcher finishes the cleanup a dead one left: the children stay on a dead process's list until it is done", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	const left = join(dir, `watch-${await deadPid()}.json`);
	writeWatchState(left, { owner: "pi-1", token: "old", children: [appChild, tuiChild] });
	hosts.respond("hc rm", [{ code: 1, stderr: "the terminal is still running" }, {}]);
	const parent = fakeParent(t);

	await sweep(dir, parent.pid, 1);

	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 2, "the first removal failed, so it was tried again");
	assert.equal(existsSync(left), false, "nothing is left to do");
});

test("a new watcher keeps what it cannot remove for the one after it", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	const left = join(dir, `watch-${await deadPid()}.json`);
	writeWatchState(left, { owner: "pi-1", token: "old", children: [appChild] });
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const parent = fakeParent(t);

	await sweep(dir, parent.pid, 1);

	assert.deepEqual(readWatchState(left)?.children, [appChild]);
});

test("a new watcher leaves alone what belongs to a live process: its own list, another Pi's, and a file a watcher still serves", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	const own = fakeParent(t);
	const other = fakeParent(t);
	const server = fakeParent(t);
	writeWatchState(join(dir, `watch-${own.pid}.json`), { token: "own", children: [appChild] });
	writeWatchState(join(dir, `watch-${other.pid}.json`), { token: "other", children: [appChild] });
	// The Pi that owned this file is dead, but its watcher is still working through the list.
	writeWatchState(join(dir, `watch-${await deadPid()}.json`), { token: "busy", watcher: server.pid, children: [appChild] });
	writeFileSync(join(dir, "notes.txt"), "not a state file");

	await sweep(dir, own.pid, 1);

	assert.deepEqual(hosts.calls(), []);
	assert.equal(readdirSync(dir).length, 4);
});

test("a watcher that starts sweeps first: the children a dead process's watcher left are cleaned by the new one", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	const left = join(dir, `watch-${await deadPid()}.json`);
	writeWatchState(left, { token: "old", children: [{ ...appChild, address: "t-left", hostName: "left-aaaaaa" }] });
	const parent = fakeParent(t);
	const mine = join(dir, `watch-${parent.pid}.json`);
	writeWatchState(mine, { token: "mine", children: [appChild] });
	const script = fileURLToPath(new URL("../watcher.ts", import.meta.url));
	const watcher = spawn(process.execPath, ["--experimental-strip-types", script, String(parent.pid), mine, "mine"], { stdio: "ignore" });
	t.after(() => {
		watcher.kill("SIGKILL");
	});

	await until(() => hosts.calls().some((call) => call[1] === "rm" && call[2] === "t-left"), 60_000);

	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-left"], ["hc", "rm", "t-left"]], "only the dead process's child, and the live parent's is not touched");
	await until(() => !existsSync(left));
	assert.equal(existsSync(mine), true);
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
