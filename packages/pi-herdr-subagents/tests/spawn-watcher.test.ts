import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { nodeBinary, spawnWatcher, writeWatchState } from "../watcher.ts";
import { installFakeHosts, tempDir, until } from "./support.ts";

const script = fileURLToPath(new URL("./spawn-watcher-script.ts", import.meta.url));

test("the watcher leads its own process group, frees its parent's stdout, and lets the parent end", async (t) => {
	const hosts = installFakeHosts(t);
	const stateFile = join(tempDir(t), "watch.json");
	writeWatchState(stateFile, { token: "token", children: [{ host: "app", name: "review", hostName: "review-1a2b3c", address: "t-review" }] });
	const parent = spawn(process.execPath, ["--experimental-strip-types", script, stateFile], { stdio: ["ignore", "pipe", "inherit"] });
	t.after(() => {
		parent.kill("SIGKILL");
	});
	let output = "";
	parent.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	const closed = new Promise<void>((resolve) => parent.once("close", () => resolve()));

	await Promise.race([closed, sleep(5000).then(() => assert.fail("the parent did not end: its watcher keeps it alive or holds its stdout"))]);

	const watcherPid = Number(output.trim());
	assert.ok(watcherPid > 0);
	const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(watcherPid)], { encoding: "utf8" }).trim());
	assert.equal(group, watcherPid, "detached: the watcher is not in its parent's process group");

	// The parent is gone, so the watcher, which was handed its pid, now cleans up.
	await until(() => hosts.calls().some((call) => call[1] === "rm"), 60_000);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("the watcher runs under node even when Pi is a compiled binary", () => {
	assert.equal(nodeBinary("/usr/local/bin/node"), "/usr/local/bin/node");
	assert.equal(nodeBinary("/opt/homebrew/bin/pi"), "node");
	assert.equal(nodeBinary("/opt/bun/bin/bun"), "node");
	assert.equal(nodeBinary("/opt/tools/not-node"), "node");
});

test("a watcher that cannot start does not crash the extension", async (t) => {
	const stateFile = join(tempDir(t), "watch.json");
	assert.equal(spawnWatcher(stateFile, "token", "/no/such/node"), undefined);
	await sleep(200);
});
