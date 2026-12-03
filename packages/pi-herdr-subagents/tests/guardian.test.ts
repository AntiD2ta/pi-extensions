import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, type GuardTiming, guard, guardChild, guardFile, processStart, readGuard, spawnGuardian, strandedGuards, writeGuard } from "../guardian.ts";
import { installFakeHosts, setEnv, tempDir, until } from "./support.ts";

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

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The guardian the guard files below name. */
const ID = "guardian-1";

/** A guard file for a child, owned by `pid`, that names the guardian `ID`. */
function guardFor(t: TestContext, child: Omit<Guard, "owner">, owner: Guard["owner"], extra: Partial<Guard> = {}): string {
	const file = join(tempDir(t), `${child.hostName}.json`);
	writeGuard(file, { ...child, owner, guardian: { id: ID }, ...extra });
	return file;
}

/** End a process that may be gone already. */
const stop = (pid: number) => {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// It ended on its own.
	}
};

/** The guardian `ID`, polling every `guardMs`. */
const run = (file: string, guardMs: number, timing: Partial<GuardTiming> = {}) => guard(file, ID, { guardMs, ...timing });

/** A process that stood in for the parent Pi and is gone. */
async function goneParent(t: TestContext) {
	const parent = fakeParent(t);
	parent.kill();
	await parent.exited;
	return parent;
}

const exitOf = (proc: ChildProcess) => new Promise<number | null>((resolve) => proc.once("exit", (code) => resolve(code)));

test("when the parent is gone the guardian cleans up its child, then removes its file", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const app = guardFor(t, appChild, { pid: parent.pid });
	const tui = guardFor(t, tuiChild, { pid: parent.pid });

	const finished = Promise.all([run(app, 20), run(tui, 20)]);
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

	const finished = run(file, 20);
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
	const finished = run(file, 20);
	await sleep(150);
	assert.deepEqual(hosts.calls(), []);
	rmSync(file);
	await finished;
});

test("a missing or unreadable file ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	await run(join(dir, "missing.json"), 20);
	writeFileSync(join(dir, "broken.json"), "{not json");
	await run(join(dir, "broken.json"), 20);
	assert.deepEqual(hosts.calls(), []);
});

test("the script polls on its own: a killed parent gets its child cleaned within a few seconds", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
	const guardian = spawn(process.execPath, ["--experimental-strip-types", script, file, "200", ID, "86400000"], { stdio: "ignore" });
	const exited = exitOf(guardian);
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
	const parent = await goneParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });
	const failing = { code: 1, stderr: "the terminal is still running" };
	hosts.respond("hc rm", [failing, failing, failing, failing, failing, failing, failing, {}]);
	const removals = () => hosts.calls().filter((call) => call[1] === "rm").length;

	const finished = run(file, 5);
	await until(() => removals() >= 3);
	assert.equal(existsSync(file), true, "the file stays while the child is still there");
	await finished;

	assert.equal(removals(), 8, "seven failures and the eighth try, which is more than a bounded retry would make");
	assert.equal(existsSync(file), false);
});

test("an agent the host no longer has does not prove its tab is gone: the guardian goes on until the tab is closed", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr agent send-keys", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	const busy = { code: 1, stderr: "server busy\n" };
	hosts.respond("herdr tab close", [busy, busy, {}]);

	await run(file, 1);

	assert.equal(hosts.calls().filter((call) => call[2] === "close").length, 3, "the tab is closed on the third try");
	assert.equal(existsSync(file), false);
});

test("a tab the host says is gone is removed, and ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr agent send-keys", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });

	await run(file, 1);

	assert.equal(hosts.calls().filter((call) => call[2] === "close").length, 1);
	assert.equal(existsSync(file), false);
});

/** What `herdr tab list` answers: the tabs, each with the label it was made with. */
const tabList = (...tabs: Array<[string, string]>) => ({ stdout: JSON.stringify({ result: { type: "tab_list", tabs: tabs.map(([tab_id, label]) => ({ tab_id, workspace_id: "w1", number: 1, label, focused: false, pane_count: 1, agent_status: "unknown" })) } }) });

test("a TUI child whose tab id never reached the guard is asked to end by its agent name, and its tab is found by the label it was made with", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
	// The tab of another child with the same name, and the person's own tab, are not this child's.
	hosts.respond("herdr tab list", tabList(["w1:t-1", "fix"], ["w1:t-fix", "fix-4d5e6f"], ["w1:t-2", "fix-aaaaaa"]));

	await run(file, 1);

	assert.deepEqual(hosts.calls(), [
		["herdr", "agent", "send-keys", "fix-4d5e6f", "ctrl+d"],
		["herdr", "tab", "list"],
		["herdr", "tab", "close", "w1:t-fix"],
	]);
	assert.equal(existsSync(file), false);
});

test("a TUI child with no tab labelled with its name has nothing to close, and the guardian ends", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
	hosts.respond("herdr tab list", tabList(["w1:t-1", "fix"]));

	await run(file, 1);

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab list"]);
	assert.equal(existsSync(file), false);
});

test("the tabs are listed in the workspace the child was made in, and a list that fails keeps the guard until it works", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { HERDR_WORKSPACE_ID: "w7" });
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
	hosts.respond("herdr tab list", [{ code: 1, stderr: "server busy\n" }, tabList(["w7:t-fix", "fix-4d5e6f"])]);

	await run(file, 1);

	assert.deepEqual(hosts.calls().filter((call) => call[2] === "list"), [["herdr", "tab", "list", "--workspace", "w7"], ["herdr", "tab", "list", "--workspace", "w7"]]);
	assert.deepEqual(hosts.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w7:t-fix"]]);
	assert.equal(existsSync(file), false);
});

test("a tab that is closed already, or a tab id the guard has, needs no list", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });

	await run(file, 1);

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab close"]);
});

test("an App child whose address was never handed over is found by its name", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "app", name: "review", hostName: "review-1a2b3c" }, { pid: parent.pid });

	await run(file, 1);

	assert.deepEqual(hosts.calls(), [["hc", "kill", "review-1a2b3c"], ["hc", "rm", "review-1a2b3c"]]);
});

test("a pid that another process now holds is no parent: the start time tells them apart", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = fakeParent(t);
	const start = processStart(parent.pid);
	assert.ok(start, "the start time of a live process can be read");

	const same = guardFor(t, appChild, { pid: parent.pid, start });
	const watching = run(same, 20);
	await sleep(150);
	assert.deepEqual(hosts.calls(), [], "the same process, so the parent lives");
	rmSync(same);
	await watching;

	// The pid is alive, but it started at another time: the parent died and its pid was given to someone else.
	const reused = guardFor(t, appChild, { pid: parent.pid, start: "Thu Jan  1 00:00:00 1970" });
	await run(reused, 20);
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

	await run(file, 20);

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab close"]);
	assert.equal(existsSync(file), false);
});

test("the guard file round-trips, and what is not a guard is not read", (t) => {
	const file = join(tempDir(t), "x.json");
	const written: Guard = { ...tuiChild, owner: { pid: 7, start: "Mon Jan  1 00:00:00 2026" }, guardian: { id: ID, pid: 9 }, abandoned: true, gaveUp: { at: 1, warnings: ["hc rm failed: busy"] } };
	writeGuard(file, written);
	assert.deepEqual(readGuard(file), written);
	const owner = { pid: 1 };
	for (const bad of ["", "[]", "null", "{}", JSON.stringify({ ...tuiChild, owner: {} }), JSON.stringify({ ...tuiChild, host: "other", owner }), JSON.stringify({ ...tuiChild, owner, guardian: 9 }), JSON.stringify({ ...tuiChild, owner, gaveUp: {} })]) {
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

test("a guardian whose file now names another one has been replaced: it ends, and asks the host nothing and leaves the file alone", async (t) => {
	const hosts = installFakeHosts(t);
	const first = fakeParent(t);
	const second = fakeParent(t);
	const file = guardFor(t, appChild, { pid: first.pid });

	const finished = run(file, 20);
	// Another process takes the child over: its owner and its guardian replace the file's.
	writeGuard(file, { ...appChild, owner: { pid: second.pid }, guardian: { id: "guardian-2" } });
	await finished;
	// The old owner dying must not matter to a guardian that is no longer the file's.
	first.kill();
	await first.exited;

	assert.deepEqual(hosts.calls(), []);
	assert.equal(readGuard(file)?.guardian?.id, "guardian-2");
});

test("a guardian replaced while it removes the child does not delete the file of the guardian that replaced it", async (t) => {
	const hosts = installFakeHosts(t);
	const dead = await goneParent(t);
	const alive = fakeParent(t);
	const file = guardFor(t, appChild, { pid: dead.pid });
	const removal = hosts.gate("rm");
	hosts.respond("hc rm", { gate: removal });

	const finished = run(file, 20);
	await until(() => hosts.calls().some((call) => call[1] === "rm"));
	// The removal is under way, and another process takes the child over.
	writeGuard(file, { ...appChild, owner: { pid: alive.pid }, guardian: { id: "guardian-2" } });
	hosts.open(removal);
	await finished;

	assert.equal(readGuard(file)?.guardian?.id, "guardian-2", "the replacement's file is as it left it");
	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 1, "and the replaced guardian tries no more");
});

test("a guardian that is replaced while it waits to try again ends at once, without trying again", async (t) => {
	const hosts = installFakeHosts(t);
	const dead = await goneParent(t);
	const alive = fakeParent(t);
	const file = guardFor(t, appChild, { pid: dead.pid });
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });

	// A pause of an hour, so that only a guardian that looks at its file while it waits can end in time.
	const finished = run(file, 20, { giveUpMs: 2 ** 40 });
	await until(() => hosts.calls().some((call) => call[1] === "rm"));
	writeGuard(file, { ...appChild, owner: { pid: alive.pid }, guardian: { id: "guardian-2" } });
	await finished;

	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 1);
});

test("a file that names no guardian is no guardian's to act on", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid }, { guardian: undefined });
	await run(file, 20);
	assert.deepEqual(hosts.calls(), []);
	assert.equal(existsSync(file), true);
});

test("the script gives up after its limit: it ends, and the file stays with what the host last said", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const parent = await goneParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
	const guardian = spawn(process.execPath, ["--experimental-strip-types", script, file, "20", ID, "300"], { stdio: "ignore" });
	t.after(() => {
		guardian.kill("SIGKILL");
	});

	assert.equal(await exitOf(guardian), 0);

	const held = readGuard(file);
	assert.ok(held, "the file stays");
	assert.equal(held.guardian?.id, ID);
	assert.match(held.gaveUp?.warnings.join("\n") ?? "", /hc rm failed: the terminal is still running/);
});

test("the guards that gave up are told from the others, whoever owned them", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	assert.deepEqual(strandedGuards(), [], "none yet, and no guard dir either");
	const stranded: Guard = { ...appChild, owner: { pid: 2 ** 22 }, guardian: { id: ID }, gaveUp: { at: 1, warnings: ["hc rm failed: busy"] } };
	writeGuard(guardFile("review-1a2b3c"), stranded);
	writeGuard(guardFile("fix-4d5e6f"), { ...tuiChild, owner: { pid: process.pid } });
	assert.deepEqual(strandedGuards(), [stranded]);
});

test("a guard that another process left is taken over, and the guardian it had ends: one guardian per child", { timeout: 60_000 }, async (t) => {
	installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const other = fakeParent(t);
	const file = guardFile(appChild.hostName);
	const timing = { guardMs: 20, giveUpMs: 60_000 };
	// The other Pi is alive, and its guardian follows it.
	writeGuard(file, { ...appChild, owner: { pid: other.pid, start: processStart(other.pid) }, guardian: { id: "old" } });
	const old = spawnGuardian(file, "old", timing);
	assert.ok(old);
	t.after(() => stop(old));

	guardChild(appChild, timing);

	const held = readGuard(file);
	assert.ok(held?.guardian?.pid);
	const replacement = held.guardian.pid;
	t.after(() => stop(replacement));
	assert.notEqual(held.guardian.id, "old");
	assert.equal(held.owner.pid, process.pid, "the file is this process's now");
	await until(() => !alive(old), 30_000);
	assert.ok(alive(replacement), "and the new guardian is the one left");
});
