import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { chargeOf, type Guard, type GuardTiming, guard, guardChild, guardFile, processStart, readGuard, releaseGuard, releaseStranded, writeGuard } from "../guardian.ts";
import { anotherPi, bounded, fakeParent, goneParent, guardianPids, installFakeHosts, setEnv, tempDir, until, useFakeNode, useFakePs, WAIT_MS, zombie } from "./support.ts";

const appChild = { host: "app", name: "review", hostName: "review-1a2b3c", address: "t-review" } as const;
const tuiChild = { host: "tui", name: "fix", hostName: "fix-4d5e6f", tabId: "w1:t-fix", paneId: "w1:p-fix" } as const;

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

/** Whether a process is running: alive, and not a zombie that only waits to be collected by the process that started it. Its own `ps`, not the one a test may have put first on PATH. */
const running = (pid: number) => {
	try {
		return !execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
	} catch {
		return false;
	}
};

/** The children of one resume: `guardChild` guards them one after the other. */
const resumed = [appChild, tuiChild, { ...appChild, name: "docs", hostName: "docs-7a8b9c", address: "t-docs" }];

/** The guardian `ID`, polling every `guardMs`. */
const run = (file: string, guardMs: number, timing: Partial<GuardTiming> = {}) => guard(file, ID, { guardMs, ...timing });

const exitOf = (proc: ChildProcess) => new Promise<number | null>((resolve) => proc.once("exit", (code) => resolve(code)));

/** For the rest of the test Pi runs from the node at `path`, which is not there unless the test made one: Pi's node after an upgrade removed it. */
function pisNodeAt(t: TestContext, path: string) {
	const real = process.execPath;
	process.execPath = path;
	t.after(() => {
		process.execPath = real;
	});
}

/**
 * For the rest of the test a `node` is first on PATH that notes each run on a line of a file, then does `body`. Returns how many runs
 * there have been. The first run of a new script can take seconds to start, as on macOS, which would use up a short limit before the
 * script ran. So it is run once here, without a note, before the test counts.
 */
function useCountedNode(t: TestContext, body: string): () => number {
	const log = join(tempDir(t), "runs");
	const node = useFakeNode(t, `[ "$1" = "--warm-up" ] && exit 0\necho run >> "${log}"\n${body}`);
	const warmUp = spawnSync(node, ["--warm-up"], { stdio: "ignore", timeout: WAIT_MS });
	assert.equal(warmUp.status, 0, `the node did not run its warm-up (${warmUp.error?.message ?? warmUp.signal})`);
	return () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
}

/** Like `useCountedNode`, but the first run hangs, as a node does that is slow to start on a busy machine, and every later run does `body`. */
function useNodeSlowOnce(t: TestContext, body: string): () => number {
	const marker = join(tempDir(t), "slow-once");
	return useCountedNode(t, `if [ ! -e "${marker}" ]; then : > "${marker}"; exec sleep 30; fi\n${body}`);
}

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

test("the script started with --probe loads and ends at once with status 0: it guards nothing", (t) => {
	const hosts = installFakeHosts(t);
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));

	const probe = spawnSync(process.execPath, ["--experimental-strip-types", script, "--probe"], { stdio: "ignore", timeout: WAIT_MS });

	assert.equal(probe.status, 0);
	assert.deepEqual(hosts.calls(), []);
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
	await bounded(new Promise((resolve) => proc.once("exit", resolve)));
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
	await bounded(first.exited);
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
	"a row with an empty tab id": rows({ tab_id: "", label: "other" }),
	"a row with an empty tab id and the label it looks for": rows({ tab_id: "", label: "fix-4d5e6f" }),
	"a row with an empty label": rows({ tab_id: "w1:t-other", label: "" }),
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

test("a child whose guard another Pi that lives owns is left to it: nothing is taken over, and its guardian still ends the child once that Pi is gone", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const other = await anotherPi(t, appChild, 50);
	await until(() => guardianPids(file).length === 1);
	const [theirs] = guardianPids(file);

	assert.match(guardChild(appChild, { guardMs: 50, giveUpMs: 60_000 }) ?? "", /another Pi/);

	assert.deepEqual(guardianPids(file), [theirs], "no guardian of this Pi runs beside it, and the one that serves the child was not ended");
	// It is still in charge: once its own Pi is gone it ends the child, once.
	other.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
	await until(() => guardianPids(file).length === 0);
});

test("a guard that another Pi writes while the node is tried is left as it is: the child is that Pi's, and no guardian of this Pi is started", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const other = fakeParent(t);
	const theirs = guardFor(t, appChild, { pid: other.pid, start: processStart(other.pid) });
	// Another Pi guards the child as the node is tried, which can take long: the node on PATH puts its guard in place, then hands over to the node that runs this test.
	useFakeNode(t, `if [ "$3" = "--probe" ]; then mkdir -p "${dirname(file)}" && cp "${theirs}" "${file}"; fi\nexec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), `its guard names another Pi as its owner (pid ${other.pid}), which keeps the child`);

	assert.deepEqual(readGuard(file), readGuard(theirs), "the guard of the other Pi is as it was");
	assert.deepEqual(guardianPids(file), [], "no guardian of this Pi was started");
});

test("letting a child's guard go leaves the guard of a child that another Pi owns: its guardian still ends the child once that Pi is gone", async (t) => {
	const hosts = installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const other = await anotherPi(t, appChild, 50);
	await until(() => guardianPids(file).length === 1);

	releaseGuard(appChild.hostName);

	other.kill();
	await until(() => hosts.calls().length >= 2);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("letting go of a stranded guard is for the incident the parent was told of: the guard of that incident goes, and one that another Pi wrote since stays", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const dead = await goneParent(t);
	const live = fakeParent(t);
	const told = { ...appChild, owner: { pid: dead.pid }, guardian: { id: "first", pid: dead.pid }, gaveUp: { at: 1, warnings: [] } };
	writeGuard(file, told);

	releaseStranded(told);
	assert.deepEqual(chargeOf(readGuard(file)), { who: "free" }, "the guard of the incident the parent was told of goes");

	// Another Pi guards the child again, which is a new incident of the same host name.
	const start = processStart(live.pid);
	writeGuard(file, { ...appChild, owner: { pid: live.pid, start }, guardian: { id: "second", pid: live.pid, start } });
	releaseStranded(told);
	assert.deepEqual(chargeOf(readGuard(file)), { who: "other", pid: live.pid }, "its guard stays, and the child is that Pi's");
});

test("a guardian that cannot be started is a problem, not a guarded child: nothing is left that says one serves it, so a retry that can start one gets it", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	// Pi's node is gone, and the node on PATH, in front of any real one, ends with status 9, as one that has no `--experimental-strip-types` does: it gets a pid, and cannot run the guardian.
	useFakeNode(t, "exit 9");
	const real = process.execPath;
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), "its guardian could not be started with node (exit 9)");

	assert.equal(existsSync(file), false, "nothing says a guardian serves the child");
	assert.deepEqual(guardianPids(file), []);
	process.execPath = real;
	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);
	await until(() => guardianPids(file).length === 1);
});

test("a guardian whose node cannot be found says why: the message holds the OS error", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	// PATH holds `ps`, which every guard needs, and nothing else: whatever nodes the machine has are out of reach.
	const bin = tempDir(t, "herdr-subagents-bin-");
	symlinkSync("/bin/ps", join(bin, "ps"));
	setEnv(t, { PATH: bin });
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), "its guardian could not be started with node (ENOENT)");

	assert.equal(existsSync(guardFile(appChild.hostName)), false, "nothing says a guardian serves the child");
});

/** Other ways a node that is found can fail to run the guardian, and what the message says of each. Each is a definite answer, so the node is run once. */
const unfitNodes = {
	"ends with status 9": { body: "exit 9", reason: "exit 9" },
	"is killed by a signal": { body: "kill -KILL $$", reason: "SIGKILL" },
};

for (const [what, { body, reason }] of Object.entries(unfitNodes)) {
	test(`a guardian whose node ${what} is no guardian: the message says ${reason}, and the node is run once`, (t) => {
		setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
		const runs = useCountedNode(t, body);
		pisNodeAt(t, join(tempDir(t), "node"));

		assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), `its guardian could not be started with node (${reason})`);

		assert.equal(runs(), 1, "a definite answer is not asked for again");
		assert.equal(existsSync(guardFile(appChild.hostName)), false, "nothing says a guardian serves the child");
	});
}

test("a node that does not answer in time is run again for each limit it is given, and then fails the start with ETIMEDOUT", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const runs = useCountedNode(t, "exec sleep 30");
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [500, 600, 700] }), "its guardian could not be started with node (ETIMEDOUT)");

	assert.equal(runs(), 3, "one run for each limit, and no more");
	assert.equal(existsSync(guardFile(appChild.hostName)), false, "nothing says a guardian serves the child");
});

test("a node that does not answer in time once is run again, and starts the guardian", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	// The first run does not answer within the first limit. Every later run hands over to the node that runs this test.
	useNodeSlowOnce(t, `exec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [1000, 20_000] }), undefined);

	await until(() => guardianPids(file).length === 1);
});

test("a node that needs more time than the first limit gives is run again with a longer one, and starts the guardian", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	// Every probe takes 1.5 s to start, as one can on a busy machine, then hands over to the node that runs this test.
	const runs = useCountedNode(t, `if [ "$3" = "--probe" ]; then sleep 1.5; fi\nexec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [500, 20_000] }), undefined);

	// The guardian shows in `ps` as its node starts, which can be before the node notes its run.
	await until(() => guardianPids(file).length === 1 && runs() >= 3);
	assert.equal(runs(), 3, "the probe that ran out of its first limit, the probe that was given more, and the guardian");
});

test("a node that does not answer in time and then fails for good is not run again, and the message names its last answer", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const runs = useNodeSlowOnce(t, "exit 9");
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [1000, 20_000, 20_000] }), "its guardian could not be started with node (exit 9)");

	assert.equal(runs(), 2, "the run that timed out, and the one that ended the tries");
	assert.equal(existsSync(guardFile(appChild.hostName)), false, "nothing says a guardian serves the child");
});

test("the children of one resume wait once for a node that does not answer: its tries run for the first child, and the others are told what they found", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const runs = useCountedNode(t, "exec sleep 30");
	pisNodeAt(t, join(tempDir(t), "node"));

	const told = resumed.map((child) => guardChild(child, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [500, 600] }));

	assert.deepEqual(told, resumed.map(() => "its guardian could not be started with node (ETIMEDOUT)"));
	assert.equal(runs(), 2, "one run for each limit, for the first child only");
	for (const child of resumed) assert.equal(existsSync(guardFile(child.hostName)), false, "nothing says a guardian serves the child");
});

test("the children of one resume are told alike of a node that fails for good, and it is run for each of them: a definite failure is quick, so it is not kept", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const runs = useCountedNode(t, "exit 9");
	pisNodeAt(t, join(tempDir(t), "node"));

	const told = resumed.map((child) => guardChild(child, { guardMs: 60_000, giveUpMs: 60_000 }));

	assert.deepEqual(told, resumed.map(() => "its guardian could not be started with node (exit 9)"));
	assert.equal(runs(), resumed.length, "one run for each child");
});

test("a node that fails for good and then works, as one does while it is replaced, starts the guardian of the next child: the failure is not kept", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const [first, next] = resumed;
	const file = guardFile(next.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	// The first run ends with status 9. Every later run hands over to the node that runs this test.
	const failed = join(tempDir(t), "failed-once");
	useCountedNode(t, `if [ ! -e "${failed}" ]; then : > "${failed}"; exit 9; fi\nexec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(first, { guardMs: 60_000, giveUpMs: 60_000 }), "its guardian could not be started with node (exit 9)");
	assert.equal(guardChild(next, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

	await until(() => guardianPids(file).length === 1);
});

test("the children of one resume wait once for a node that answers: it is run for the first child, and the others are guarded on its answer", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const files = resumed.map((child) => guardFile(child.hostName));
	t.after(() => files.forEach((file) => guardianPids(file).forEach(stop)));
	const log = join(tempDir(t), "probes");
	// The node on PATH notes each probe, and hands over to the node that runs this test.
	useFakeNode(t, `if [ "$3" = "--probe" ]; then echo probe >> "${log}"; fi\nexec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	const told = resumed.map((child) => guardChild(child, { guardMs: 60_000, giveUpMs: 60_000 }));

	assert.deepEqual(told, resumed.map(() => undefined));
	assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1, "one probe, not one for each child");
	await until(() => files.every((file) => guardianPids(file).length === 1));
});

test("what a node answered belongs to the PATH that found it: the node another PATH finds is run", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const real = process.execPath;
	pisNodeAt(t, join(tempDir(t), "node"));
	useFakeNode(t, "exec sleep 30");
	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000, probeMs: [500] }), "its guardian could not be started with node (ETIMEDOUT)");
	// Another node is first on PATH now. It hands over to the node that runs this test.
	useFakeNode(t, `exec "${real}" "$@"`);

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

	await until(() => guardianPids(file).length === 1);
});

test("a guardian that Pi's own node cannot run names that node by its path", (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const node = join(tempDir(t), "node");
	writeFileSync(node, "#!/bin/sh\nexit 9\n", { mode: 0o755 });
	pisNodeAt(t, node);

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), `its guardian could not be started with ${node} (exit 9)`);

	assert.equal(existsSync(guardFile(appChild.hostName)), false, "nothing says a guardian serves the child");
});

test("a node is asked again once its answer is no longer reused: the node on PATH that an upgrade replaces after a start that worked is no guardian", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const timing = { guardMs: 60_000, giveUpMs: 60_000, probeReuseMs: 200 };
	// The node on PATH works: it hands over to the node that runs this test.
	const node = useFakeNode(t, `exec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));
	assert.equal(guardChild(appChild, timing), undefined);
	await until(() => guardianPids(file).length === 1);
	// The guardian is gone, and the node on PATH is replaced, in place, with one that cannot run it.
	guardianPids(file).forEach(stop);
	await until(() => guardianPids(file).length === 0);
	writeFileSync(node, "#!/bin/sh\nexit 9\n", { mode: 0o755 });
	await sleep(timing.probeReuseMs + 100);

	assert.equal(guardChild(appChild, timing), "its guardian could not be started with node (exit 9)");
});

test("the node is tried the way the guardian is run: with the same flag and the same script", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const log = join(tempDir(t), "runs");
	const runs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
	// The node on PATH notes how it was asked to run, and hands over to the node that runs this test.
	useFakeNode(t, `echo "$1 $2" >> "${log}"\nexec "${process.execPath}" "$@"`);
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);
	await until(() => runs().length === 2);

	const [probe, guardian] = runs();
	assert.match(probe, /^--experimental-strip-types \S*guardian\.ts$/);
	assert.equal(guardian, probe);
});

test("a guardian that runs is kept without asking the node again: the node is asked only when a guardian is started", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const { address, ...unplaced } = appChild;
	assert.equal(guardChild(unplaced, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);
	await until(() => guardianPids(file).length === 1);
	const [guardian] = guardianPids(file);
	// The node is gone while the guardian runs, as the host makes the child and the extension tells the guardian where it is.
	useFakeNode(t, "exit 9");
	pisNodeAt(t, join(tempDir(t), "node"));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

	assert.equal(readGuard(file)?.address, address, "the guard knows where the host holds the child");
	assert.deepEqual(guardianPids(file), [guardian], "the guardian that runs still serves the child");
});

test("a Pi whose node an upgrade removed still starts a guardian, with the node on PATH", async (t) => {
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-"), PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin` });
	const file = guardFile(appChild.hostName);
	t.after(() => guardianPids(file).forEach(stop));
	const real = process.execPath;
	process.execPath = join(tempDir(t), "Cellar", "node", "26.14.0", "bin", "node");
	t.after(() => {
		process.execPath = real;
	});

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);
	await until(() => guardianPids(file).length === 1);
});

test("a guard that cannot be written is a problem the caller is told, not an exception: nothing says a guardian serves the child", async (t) => {
	const agent = tempDir(t, "herdr-subagents-agent-");
	setEnv(t, { PI_CODING_AGENT_DIR: agent });
	// Where the directory of the guards belongs there is a file, which not even root can write a guard in.
	mkdirSync(join(agent, "subagents"), { recursive: true });
	writeFileSync(join(agent, "subagents", ".guard"), "");

	assert.match(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }) ?? "", /its guard could not be written \(/);

	assert.deepEqual(guardianPids(guardFile(appChild.hostName)), [], "no guardian was started");
});

test("a guardian of this Pi that is a zombie, which only waits to be collected, serves nothing: another one is started", async (t) => {
	installFakeHosts(t);
	setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
	const file = guardFile(appChild.hostName);
	const dead = await zombie(t);
	writeGuard(file, { ...appChild, owner: { pid: process.pid, start: processStart(process.pid) }, guardian: { id: "old", pid: dead, start: processStart(dead) } });
	t.after(() => guardianPids(file).forEach(stop));

	assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

	assert.equal(guardianPids(file).length, 1, "a guardian of its own was started");
});

test("an owner that is a zombie is gone: its guardian cleans the child up", async (t) => {
	const hosts = installFakeHosts(t);
	const owner = await zombie(t);
	const file = guardFor(t, appChild, { pid: owner, start: processStart(owner) });

	await bounded(run(file, 20));

	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

/** A guardian of this Pi that cannot be told from another process: what its file says of it. */
const unknownGuardians: Array<[string, (t: TestContext) => NonNullable<Guard["guardian"]>]> = [
	["a process holds its pid, and no start time was kept to tell them apart", (t) => ({ id: "old", pid: fakeParent(t).pid })],
	["its pid was never recorded", () => ({ id: "old" })],
	[
		"`ps` cannot read the process that holds its pid",
		(t) => {
			const holder = fakeParent(t);
			const start = processStart(holder.pid);
			useFakePs(t, `if [ "$4" = "${holder.pid}" ]; then exit 1; fi\nexec /bin/ps "$@"`);
			return { id: "old", pid: holder.pid, start };
		},
	],
];

for (const [why, arrange] of unknownGuardians) {
	test(`a guardian of this Pi that cannot be told from another process is left in charge, and no other is started beside it: ${why}`, (t) => {
		installFakeHosts(t);
		setEnv(t, { PI_CODING_AGENT_DIR: tempDir(t, "herdr-subagents-agent-") });
		const file = guardFile(appChild.hostName);
		const guardian = arrange(t);
		writeGuard(file, { ...appChild, owner: { pid: process.pid, start: processStart(process.pid) }, guardian });
		t.after(() => guardianPids(file).forEach(stop));

		assert.equal(guardChild(appChild, { guardMs: 60_000, giveUpMs: 60_000 }), undefined);

		assert.deepEqual(guardianPids(file), [], "nothing replaced it, so no guardian of this Pi was started");
		if (guardian.pid !== undefined) assert.ok(running(guardian.pid), "and the process that holds its pid was not signalled");
	});
}
