import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, GUARD_TIMING, type GuardTiming, guard, guardChild, guardFile, processStart, readGuard, releaseStranded, strandedGuards, writeGuard } from "../guardian.ts";
import { anotherPi, bounded, guardianPids, installFakeHosts, setEnv, tempDir, until, useFakePs } from "./support.ts";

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

/** Whether a process is running: alive, and not a zombie that only waits to be collected by the process that started it. */
const running = (pid: number) => {
	try {
		return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
	} catch {
		return false;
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
	await bounded(finished);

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
	await bounded(finished);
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
	await bounded(finished);
});

test("a missing or unreadable file ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const dir = tempDir(t);
	await bounded(run(join(dir, "missing.json"), 20));
	writeFileSync(join(dir, "broken.json"), "{not json");
	await bounded(run(join(dir, "broken.json"), 20));
	assert.deepEqual(hosts.calls(), []);
});

test("the script polls on its own: a killed parent gets its child cleaned within a few seconds", async (t) => {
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
	assert.equal(await bounded(exited), 0);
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
	await bounded(finished);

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

	await bounded(run(file, 1));

	assert.equal(hosts.calls().filter((call) => call[2] === "close").length, 3, "the tab is closed on the third try");
	assert.equal(existsSync(file), false);
});

test("a tab the host says is gone is removed, and ends the guardian", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr agent send-keys", { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' });
	hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });

	await bounded(run(file, 1));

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

	await bounded(run(file, 1));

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

	await bounded(run(file, 1));

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab list"]);
	assert.equal(existsSync(file), false);
});

test("the tabs are listed in the workspace the child was made in, not the one the guardian runs in, and a list that fails keeps the guard until it works", async (t) => {
	const hosts = installFakeHosts(t);
	// The Pi that adopted the child since runs in another workspace, and its guardian inherits that.
	setEnv(t, { HERDR_WORKSPACE_ID: "w9" });
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f", workspaceId: "w7" }, { pid: parent.pid });
	hosts.respond("herdr tab list", [{ code: 1, stderr: "server busy\n" }, tabList(["w7:t-fix", "fix-4d5e6f"])]);

	await bounded(run(file, 1));

	assert.deepEqual(hosts.calls().filter((call) => call[2] === "list"), [["herdr", "tab", "list", "--workspace", "w7"], ["herdr", "tab", "list", "--workspace", "w7"]]);
	assert.deepEqual(hosts.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w7:t-fix"]]);
	assert.equal(existsSync(file), false);
});

test("a child that was made with no workspace named is looked for with none, whatever workspace the guardian runs in", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { HERDR_WORKSPACE_ID: "w9" });
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
	hosts.respond("herdr tab list", tabList(["w1:t-fix", "fix-4d5e6f"]));

	await bounded(run(file, 1));

	assert.deepEqual(hosts.calls().filter((call) => call[2] === "list"), [["herdr", "tab", "list"]]);
});

test("a tab that is closed already, or a tab id the guard has, needs no list", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, tuiChild, { pid: parent.pid });
	hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });

	await bounded(run(file, 1));

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys", "tab close"]);
});

test("an App child whose address was never handed over is found by its name", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, { host: "app", name: "review", hostName: "review-1a2b3c" }, { pid: parent.pid });

	await bounded(run(file, 1));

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
	await bounded(watching);

	// The pid is alive, but it started at another time: the parent died and its pid was given to someone else.
	const reused = guardFor(t, appChild, { pid: parent.pid, start: "Thu Jan  1 00:00:00 1970" });
	await bounded(run(reused, 20));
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

	await bounded(run(file, 20));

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
	const code = await bounded(new Promise<number | null>((resolve) => run.once("exit", resolve)));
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
	await bounded(finished);
	// The old owner dying must not matter to a guardian that is no longer the file's.
	first.kill();
	await first.exited;
	assert.deepEqual(hosts.calls(), []);

	// The replaced guardian left the file as it found it: the replacement still ends the child once its own owner is gone.
	const replacement = guard(file, "guardian-2", { guardMs: 20 });
	second.kill();
	await bounded(replacement);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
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
	await bounded(finished);
	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 1, "the replaced guardian tries no more");

	// The replacement still has its file: it ends the child once its own owner is gone.
	const replacement = guard(file, "guardian-2", { guardMs: 20 });
	alive.kill();
	await bounded(replacement);
	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 2);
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
	await bounded(finished);

	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 1);
});

test("a file that names no guardian is no guardian's to act on", async (t) => {
	const hosts = installFakeHosts(t);
	const parent = await goneParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid }, { guardian: undefined });
	await bounded(run(file, 20));
	assert.deepEqual(hosts.calls(), []);
	assert.equal(existsSync(file), true);
});

test("the script gives up after its limit, and ends", async (t) => {
	const hosts = installFakeHosts(t);
	hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const parent = await goneParent(t);
	const file = guardFor(t, appChild, { pid: parent.pid });
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
	const guardian = spawn(process.execPath, ["--experimental-strip-types", script, file, "20", ID, "300"], { stdio: "ignore" });
	t.after(() => {
		guardian.kill("SIGKILL");
	});

	assert.equal(await bounded(exitOf(guardian)), 0);
	assert.ok(hosts.calls().some((call) => call[1] === "rm"), "it tried to remove the child first");
});

test("the guards that gave up are told from the others: the ones nothing serves now, and the ones this Pi adopted", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	assert.deepEqual(strandedGuards(), [], "none yet, and no guard dir either");
	const gaveUp = { at: 1, warnings: ["hc rm failed: busy"] };
	const other = fakeParent(t);
	const served = { id: ID, pid: other.pid, start: processStart(other.pid) };
	const named = (hostName: string, guard: Partial<Guard>) => writeGuard(guardFile(hostName), { ...appChild, hostName, owner: { pid: 2 ** 22 }, guardian: { id: ID }, ...guard });
	named("left-aaaaaa", { gaveUp });
	named("served-bbbbbb", { gaveUp, guardian: served });
	named("adopted-cccccc", { gaveUp, guardian: served, owner: { pid: process.pid, start: processStart(process.pid) } });
	named("working-dddddd", {});
	assert.deepEqual(strandedGuards().map((guard) => guard.hostName).sort(), ["adopted-cccccc", "left-aaaaaa"], "a guardian of another Pi that works on one is left to it, and one that did not give up is no stranded child");
});

test("a Pi that takes a child over ends the guardian that served it first, so two never run for one child, and the replacement ends the child once its owner is gone", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	// The first Pi is alive, and its guardian does not look at it again for a minute.
	await anotherPi(t, appChild, 60_000);
	await until(() => guardianPids(file).length === 1);
	const [old] = guardianPids(file);

	const second = await anotherPi(t, appChild, 50);

	assert.deepEqual(guardianPids(file).filter((pid) => pid === old), [], "the old guardian is gone by the time the new one is named");
	assert.equal(guardianPids(file).length, 1, "and the replacement is the only one");
	// The replacement follows the second Pi: it ends the child once that Pi is gone, and only it does.
	second.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	await until(() => guardianPids(file).length === 0);
});

test("a takeover signals only the process the file names: a pid that another process holds now is left alone", async (t) => {
	installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const owner = fakeParent(t);
	// The guardian the file names ended, and its pid went to this process, which started at another time.
	const bystander = fakeParent(t);
	writeGuard(file, { ...appChild, owner: { pid: owner.pid, start: processStart(owner.pid) }, guardian: { id: "old", pid: bystander.pid, start: "Thu Jan  1 00:00:00 1970" } });

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined, "the file's guardian is gone, so a guardian of its own took the child");
	t.after(() => guardianPids(file).forEach(stop));

	assert.ok(running(bystander.pid), "the process that holds the pid now is not the guardian, and is not ended");
	assert.equal(guardianPids(file).length, 1, "a guardian of its own was started");
});

/**
 * A process that stands where a guardian was, which the guard file for `appChild` names. It ignores SIGTERM and counts the ones
 * it gets, so that taking the child over from it needs a SIGKILL, a while after the first signal. Resolves once it is set up.
 */
async function stubbornGuardian(t: TestContext) {
	const signals = join(tempDir(t), "signals");
	const proc = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => require("node:fs").appendFileSync(${JSON.stringify(signals)}, "x")); console.log("ready"); setTimeout(() => {}, 60000)`], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => {
		proc.kill("SIGKILL");
	});
	let output = "";
	proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	await until(() => output.includes("ready"));
	if (proc.pid === undefined) throw new Error("the guardian stand-in did not start");
	const owner = fakeParent(t);
	writeGuard(guardFile(appChild.hostName), { ...appChild, owner: { pid: owner.pid, start: processStart(owner.pid) }, guardian: { id: "old", pid: proc.pid, start: processStart(proc.pid) } });
	return { pid: proc.pid, signals, received: () => (existsSync(signals) ? readFileSync(signals, "utf8").length : 0) };
}

test("a takeover looks at the guardian again before each signal: once its pid is another process's, that one gets none", async (t) => {
	installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const old = await stubbornGuardian(t);
	// Once the guardian has been asked to end, its pid is some other process's, as `ps` tells it.
	useFakePs(t, `if [ "$2" = "lstart=" ] && [ "$4" = "${old.pid}" ] && [ -e ${old.signals} ]; then echo "Thu Jan  1 00:00:00 1970"; else exec /bin/ps "$@"; fi`);

	t.after(() => guardianPids(file).forEach(stop));
	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

	assert.equal(old.received(), 1, "the guardian was asked to end once");
	assert.ok(running(old.pid), "and the process that holds its pid by then was not killed after it");
});

test("a guardian that cannot be told from another process is left in charge: no second one starts, the problem is returned, and it still ends the child once its owner is gone", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const other = await anotherPi(t, appChild, 50);
	await until(() => guardianPids(file).length === 1);
	const [incumbent] = guardianPids(file);
	// `ps` cannot read that one process, so nothing says whether it is the guardian that the file names.
	useFakePs(t, `if [ "$4" = "${incumbent}" ]; then exit 1; fi\nexec /bin/ps "$@"`);

	const problem = guardChild(appChild, { guardMs: 50, giveUpMs: 60_000 });

	assert.match(problem ?? "", /guardian/);
	assert.deepEqual(guardianPids(file), [incumbent], "no second guardian runs, and the one that served the child was not ended");
	// It is still in charge: once its own Pi is gone it ends the child, once.
	other.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	await until(() => guardianPids(file).length === 0);
});

test("a guardian the file names with no start time cannot be told from the process that holds its pid: it is left in charge, and nothing is signalled", async (t) => {
	installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const holder = fakeParent(t);
	writeGuard(file, { ...appChild, owner: { pid: 2 ** 22 }, guardian: { id: "old", pid: holder.pid } });

	const problem = guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 });

	assert.match(problem ?? "", /guardian/);
	assert.ok(running(holder.pid), "the process that holds the pid was not signalled");
	assert.deepEqual(guardianPids(file), [], "and no guardian of this Pi was started");
});

test("two Pis that take a child over at the same moment take turns: the first ends the guardian that served it, and the second ends the first's, so one remains", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const old = await stubbornGuardian(t);
	// Both Pis have loaded, and wait to take the child over.
	const gates = [hosts.gate("first"), hosts.gate("second")];
	const first = await anotherPi(t, appChild, 50, { gate: gates[0] });
	const second = await anotherPi(t, appChild, 50, { gate: gates[1] });
	hosts.open(gates[0]);
	// The first is now in the middle of ending the guardian, which takes it a second. The second comes in then.
	await until(() => old.received() === 1);
	hosts.open(gates[1]);
	await first.said("ready");
	await second.said("ready");

	assert.equal(old.received(), 1, "the second did not ask the guardian that served the child to end: it waited, and then took the first's");
	assert.equal(guardianPids(file).length, 1, "one guardian remains");
	// It follows the second Pi, the one that took the child over last.
	second.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	await until(() => guardianPids(file).length === 0);
	assert.equal(hosts.calls().length, 2, "and the first Pi's guardian, which was ended, did nothing");
});

test("a Pi killed in the middle of taking a child over does not hold up the next one", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const old = await stubbornGuardian(t);
	const gate = hosts.gate("takeover");
	const first = await anotherPi(t, appChild, 50, { gate });
	hosts.open(gate);
	// The first is in the middle of ending the guardian, which takes it a second.
	await until(() => old.received() === 1);
	first.kill();

	t.after(() => guardianPids(file).forEach(stop));
	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined, "whatever the first held is no one's now");
	assert.equal(guardianPids(file).length, 1);
});

test("a Pi that cannot get the guard file in time, because another is in the middle of taking the child over, takes none of it and says so", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const old = await stubbornGuardian(t);
	const gate = hosts.gate("takeover");
	const first = await anotherPi(t, appChild, 50, { gate });
	hosts.open(gate);
	// The first is in the middle of ending the guardian, which takes it a second.
	await until(() => old.received() === 1);

	const problem = guardChild(appChild, { guardMs: 50, giveUpMs: 60_000, lockMs: 100 });

	assert.match(problem ?? "", /another process is changing its guard file/);
	await first.said("ready");
	assert.equal(guardianPids(file).length, 1, "the first's guardian is the only one: this Pi started none");
	first.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("a TUI child that a Pi in another workspace guards is looked for, if its tab id never reached the guard, in the workspace its tab was made in", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	hosts.respond("herdr tab list", tabList(["w7:t-fix", "fix-4d5e6f"]));
	// The Pi runs in workspace w9, and its guardian inherits that, but the child's tab was made in w7.
	const other = await anotherPi(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f", workspaceId: "w7" }, 50, { env: { HERDR_WORKSPACE_ID: "w9" } });

	other.kill();
	await until(() => hosts.calls().some((call) => call[2] === "close"));

	assert.deepEqual(hosts.calls(), [["herdr", "agent", "send-keys", "fix-4d5e6f", "ctrl+d"], ["herdr", "tab", "list", "--workspace", "w7"], ["herdr", "tab", "close", "w7:t-fix"]]);
});

test("a guardian replaced while it ends the agent does not go on to close the tab", async (t) => {
	const hosts = installFakeHosts(t);
	const dead = await goneParent(t);
	const live = fakeParent(t);
	const file = guardFor(t, tuiChild, { pid: dead.pid });
	const keys = hosts.gate("keys");
	hosts.respond("herdr agent send-keys", { gate: keys });

	const finished = run(file, 20);
	await until(() => hosts.calls().some((call) => call[2] === "send-keys"));
	// Another process takes the child over while the agent is being asked to end.
	writeGuard(file, { ...tuiChild, owner: { pid: live.pid }, guardian: { id: "guardian-2" } });
	hosts.open(keys);
	await bounded(finished);

	assert.deepEqual(hosts.calls().map((call) => call.slice(1, 3).join(" ")), ["agent send-keys"], "the next command is the replacement's to run");
});

test("a guardian replaced while it kills the terminal does not go on to remove it", async (t) => {
	const hosts = installFakeHosts(t);
	const dead = await goneParent(t);
	const live = fakeParent(t);
	const file = guardFor(t, appChild, { pid: dead.pid });
	const kill = hosts.gate("kill");
	hosts.respond("hc kill", { gate: kill });

	const finished = run(file, 20);
	await until(() => hosts.calls().some((call) => call[1] === "kill"));
	writeGuard(file, { ...appChild, owner: { pid: live.pid }, guardian: { id: "guardian-2" } });
	hosts.open(kill);
	await bounded(finished);

	assert.deepEqual(hosts.calls().map((call) => call[1]), ["kill"]);
});

/** What `herdr tab list` answers with these rows. */
const rows = (...tabs: unknown[]) => JSON.stringify({ result: { type: "tab_list", tabs } });

/** Answers a `herdr tab list` can give that name no tab, or not every tab, whether or not there is one. */
const unreadable = {
	"text that is not JSON": "<html>502 Bad Gateway</html>",
	"JSON that holds no tabs": JSON.stringify({ result: {} }),
	"tabs that are no list": JSON.stringify({ result: { type: "tab_list", tabs: "none" } }),
	"a row that is no tab": rows("junk"),
	"a row with no label": rows({ tab_id: "w1:t-other" }),
	"a row with no tab id": rows({ label: "other" }),
	"a row whose tab id is no text": rows({ tab_id: 7, label: "other" }),
	"a row it cannot read beside the tab it looks for": rows({ tab_id: "w1:t-fix", label: "fix-4d5e6f" }, null),
};

for (const [what, answer] of Object.entries(unreadable)) {
	test(`a tab list that succeeds with ${what} says nothing sure about the tab: the guardian asks again until it can read every row`, async (t) => {
		const hosts = installFakeHosts(t);
		const parent = await goneParent(t);
		const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
		hosts.respond("herdr tab list", [{ stdout: answer }, tabList(["w1:t-fix", "fix-4d5e6f"])]);

		await bounded(run(file, 1));

		assert.equal(hosts.calls().filter((call) => call[2] === "list").length, 2, "the first answer proved nothing");
		assert.deepEqual(hosts.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w1:t-fix"]]);
	});
}

/** A guard whose guardian gave up, as the parent is told of it. */
const left = (hostName: string, gaveUpAt: number): Guard => ({ ...appChild, hostName, owner: { pid: 2 ** 22 }, guardian: { id: ID }, gaveUp: { at: gaveUpAt, warnings: ["hc rm failed: busy"] } });

test("a stranded guard that is still the one the parent was told of is let go", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	writeGuard(guardFile("left-aaaaaa"), left("left-aaaaaa", 1));
	const [told] = strandedGuards();

	releaseStranded(told, GUARD_TIMING);

	assert.deepEqual(strandedGuards(), []);
});

test("a stranded guard that gave up again since the parent was told is another report's: it is not let go", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	writeGuard(guardFile("left-aaaaaa"), left("left-aaaaaa", 1));
	const [told] = strandedGuards();
	writeGuard(guardFile("left-aaaaaa"), left("left-aaaaaa", 2));

	releaseStranded(told, GUARD_TIMING);

	assert.deepEqual(strandedGuards().map((guard) => guard.gaveUp?.at), [2]);
});

test("a stranded guard that another Pi took over since the parent was told is that Pi's: letting go leaves it, and its guardian still ends the child", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	writeGuard(guardFile(appChild.hostName), left(appChild.hostName, 1));
	const [told] = strandedGuards();
	const other = await anotherPi(t, appChild, 50);

	releaseStranded(told, GUARD_TIMING);

	other.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});
