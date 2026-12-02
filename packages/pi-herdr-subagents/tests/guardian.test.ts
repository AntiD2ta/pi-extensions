import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, guard, processStart, readGuard, writeGuard } from "../guardian.ts";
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

/** A guard file for a child, owned by `pid`. */
function guardFor(t: TestContext, child: Omit<Guard, "owner">, owner: Guard["owner"], extra: Partial<Guard> = {}): string {
	const file = join(tempDir(t), `${child.hostName}.json`);
	writeGuard(file, { ...child, owner, ...extra });
	return file;
}

test("when the parent is gone the guardian cleans up its child, then removes its file", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const app = guardFor(t, appChild, { pid: parent.pid });
	const tui = guardFor(t, tuiChild, { pid: parent.pid });

	const finished = Promise.all([guard(app, 20), guard(tui, 20)]);
	await sleep(100);
	assert.deepEqual(hosts.calls(), [], "nothing is touched while the parent lives");
	parent.kill();
	await finished;

	const calls = hosts.calls();
	assert.deepEqual(calls.filter((call) => call[0] === "hc"), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	assert.deepEqual(calls.filter((call) => call[0] === "herdr"), [["herdr", "agent", "send-keys", "fix-4d5e6f", "ctrl+d"], ["herdr", "tab", "close", "w1:t-fix"]]);
	assert.equal(existsSync(app) || existsSync(tui), false);
});

test("a released child, whose file is gone, ends the guardian without any cleanup, even after the parent is gone", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });

	const finished = guard(file, 20);
	await sleep(60);
	// The extension removed the child itself, and the file with it.
	rmSync(file);
	parent.kill();
	await finished;
	assert.deepEqual(hosts.calls(), []);
});

test("a parent that exists but cannot be signalled still counts as alive", async (t) => {
	// Signalling pid 1 gives EPERM for a normal user, and plain success for root.
	const hosts = installFakeHosts(t);
	const file = guardFor(t, appChild, { pid: 1 });
	const finished = guard(file, 20);
	await sleep(150);
	assert.deepEqual(hosts.calls(), []);
	rmSync(file);
	await finished;
});

test("a missing or unreadable file ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	await guard(join(dir, "missing.json"), 20);
	writeFileSync(join(dir, "broken.json"), "{not json");
	await guard(join(dir, "broken.json"), 20);
	assert.deepEqual(hosts.calls(), []);
});

test("the script polls on its own: a killed parent gets its child cleaned within a few seconds", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
	const guardian = spawn(process.execPath, ["--experimental-strip-types", script, file, "200"], { stdio: "ignore" });
	const exited = new Promise<number | null>((resolve) => guardian.once("exit", (code) => resolve(code)));
	t.after(() => {
		guardian.kill("SIGKILL");
	});

	// Long enough for the guardian to start and make its first check with the parent alive, so that the kill is
	// noticed by a later poll and not by the first look.
	await sleep(1500);
	assert.deepEqual(hosts.calls(), []);
	parent.kill();
	assert.equal(await exited, 0);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	assert.equal(existsSync(file), false);
});

test("a child that cannot be removed is tried again, however many times it takes, and the file stays until it is gone", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	const file = guardFor(t, appChild, { pid: parent.pid });
	const failing = { code: 1, stderr: "the terminal is still running" };
	hosts.respond("hc rm", [failing, failing, failing, failing, failing, failing, failing, {}]);
	const removals = () => hosts.calls().filter((call) => call[1] === "rm").length;

	const finished = guard(file, 5);
	await until(() => removals() >= 3);
	assert.equal(existsSync(file), true, "the file stays while the child is still there");
	await finished;

	assert.equal(removals(), 8, "seven failures and the eighth try, which is more than a bounded retry would make");
	assert.equal(existsSync(file), false);
});

test("an agent the host no longer has does not prove its tab is gone: the guardian goes on until the tab is closed", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr agent send-keys", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	const busy = { code: 1, stderr: "server busy\n" };
	hosts.respond("herdr tab close", [busy, busy, {}]);

	await guard(file, 1);

	assert.equal(hosts.calls().filter((call) => call[2] === "close").length, 3, "the tab is closed on the third try");
	assert.equal(existsSync(file), false);
});

test("a tab the host says is gone is removed, and ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr agent send-keys", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });

	await guard(file, 1);

	assert.equal(hosts.calls().filter((call) => call[2] === "close").length, 1);
	assert.equal(existsSync(file), false);
});

test("a TUI child whose tab id was never handed over is asked to end by its agent name, and nothing more can be done", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });

	await guard(file, 1);

	assert.deepEqual(hosts.calls(), [["herdr", "agent", "send-keys", "fix-4d5e6f", "ctrl+d"]]);
	assert.equal(existsSync(file), false);
});

test("an App child whose address was never handed over is found by its name", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	const file = guardFor(t, { host: "app", name: "review", hostName: "review-1a2b3c" }, { pid: parent.pid });

	await guard(file, 1);

	assert.deepEqual(hosts.calls(), [["hc", "kill", "review-1a2b3c"], ["hc", "rm", "review-1a2b3c"]]);
});

test("a pid that another process now holds is no parent: the start time tells them apart", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const start = processStart(parent.pid);
	assert.ok(start, "the start time of a live process can be read");

	const same = guardFor(t, appChild, { pid: parent.pid, start });
	const watching = guard(same, 20);
	await sleep(150);
	assert.deepEqual(hosts.calls(), [], "the same process, so the parent lives");
	rmSync(same);
	await watching;

	// The pid is alive, but it started at another time: the parent died and its pid was given to someone else.
	const reused = guardFor(t, appChild, { pid: parent.pid, start: "Thu Jan  1 00:00:00 1970" });
	await guard(reused, 20);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("a process that has ended has no start time", async () => {
	const proc = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
	await new Promise((resolve) => proc.once("exit", resolve));
	assert.equal(processStart(proc.pid ?? 0), undefined);
});

test("an abandoned child is cleaned up at once, whatever its parent does", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid }, { abandoned: true });

	await guard(file, 20);

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab close"]);
	assert.equal(existsSync(file), false);
});

test("the guard file round-trips, and what is not a guard is not read", (t) => {
	const file = join(tempDir(t), "x.json");
	const written: Guard = { ...tuiChild, owner: { pid: 7, start: "Mon Jan  1 00:00:00 2026" }, guardian: 9, abandoned: true };
	writeGuard(file, written);
	assert.deepEqual(readGuard(file), written);
	for (const bad of ["", "[]", "null", "{}", JSON.stringify({ ...tuiChild, owner: {} }), JSON.stringify({ ...tuiChild, host: "other", owner: { pid: 1 } })]) {
		writeFileSync(file, bad);
		assert.equal(readGuard(file), undefined, bad);
	}
});

test("importing the guardian never throws, even when argv[1] is no real file, as in a compiled Pi", async (t) => {
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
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
