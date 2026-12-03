import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, type GuardTiming, guard, guardChild, guardFile, processStart, readGuard, strandedGuards, writeGuard } from "../guardian.ts";
import { guardianPids, installFakeHosts, setEnv, tempDir, until } from "./support.ts";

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

	// The replaced guardian left the file as it found it: the replacement still ends the child once its own owner is gone.
	const replacement = guard(file, "guardian-2", { guardMs: 20 });
	second.kill();
	await replacement;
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
	await finished;
	assert.equal(hosts.calls().filter((call) => call[1] === "rm").length, 1, "the replaced guardian tries no more");

	// The replacement still has its file: it ends the child once its own owner is gone.
	const replacement = guard(file, "guardian-2", { guardMs: 20 });
	alive.kill();
	await replacement;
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

	assert.equal(await exitOf(guardian), 0);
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

const guardScript = fileURLToPath(new URL("./guard-script.ts", import.meta.url));

/** A Pi of its own that names a guardian for `appChild`, and lives until it is killed. Resolves once the guardian is named. */
async function guardingPi(t: TestContext, guardMs: number) {
	const proc = spawn(process.execPath, ["--experimental-strip-types", guardScript, appChild.hostName, String(guardMs)], { stdio: ["ignore", "pipe", "inherit"] });
	t.after(() => {
		proc.kill("SIGKILL");
	});
	let output = "";
	proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	await until(() => output.includes("ready"));
	return { kill: () => proc.kill("SIGKILL") };
}

test("a Pi that takes a child over ends the guardian that served it first, so two never run for one child, and the replacement ends the child once its owner is gone", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	// The first Pi is alive, and its guardian does not look at it again for a minute.
	await guardingPi(t, 60_000);
	await until(() => guardianPids(file).length === 1);
	const [old] = guardianPids(file);

	const second = await guardingPi(t, 50);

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

	guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 });
	t.after(() => guardianPids(file).forEach(stop));

	assert.ok(running(bystander.pid), "the process that holds the pid now is not the guardian, and is not ended");
	assert.equal(guardianPids(file).length, 1, "a guardian of its own was started");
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
	await finished;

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
	await finished;

	assert.deepEqual(hosts.calls().map((call) => call[1]), ["kill"]);
});

/** Answers a `herdr tab list` can give that name no tab at all, whether or not there is one. */
const unreadable = {
	"text that is not JSON": "<html>502 Bad Gateway</html>",
	"JSON that holds no tabs": JSON.stringify({ result: {} }),
	"tabs that are no list": JSON.stringify({ result: { type: "tab_list", tabs: "none" } }),
};

for (const [what, answer] of Object.entries(unreadable)) {
	test(`a tab list that succeeds with ${what} says nothing about the tab: the guardian asks again until it can read one`, async (t) => {
		const hosts = installFakeHosts(t);
		const parent = await goneParent(t);
		const file = guardFor(t, { host: "tui", name: "fix", hostName: "fix-4d5e6f" }, { pid: parent.pid });
		hosts.respond("herdr tab list", [{ stdout: answer }, tabList(["w1:t-fix", "fix-4d5e6f"])]);

		await run(file, 1);

		assert.equal(hosts.calls().filter((call) => call[2] === "list").length, 2, "the first answer proved nothing");
		assert.deepEqual(hosts.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w1:t-fix"]]);
		assert.equal(existsSync(file), false);
	});
}
