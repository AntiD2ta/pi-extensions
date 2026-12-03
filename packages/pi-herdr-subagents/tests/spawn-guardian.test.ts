import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { nodeBinary, spawnGuardian } from "../guardian.ts";
import { installFakeHosts, tempDir, until } from "./support.ts";

const script = fileURLToPath(new URL("./spawn-guardian-script.ts", import.meta.url));

test("the guardian leads its own process group, frees its parent's stdout, and lets the parent end", { timeout: 60_000 }, async (t) => {
	const hosts = installFakeHosts(t);
	const file = join(tempDir(t), "review-1a2b3c.json");
	const parent = spawn(process.execPath, ["--experimental-strip-types", script, file], { stdio: ["ignore", "pipe", "inherit"] });
	t.after(() => {
		parent.kill("SIGKILL");
	});
	let output = "";
	parent.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	const closed = new Promise<void>((resolve) => parent.once("close", () => resolve()));

	// A guardian that keeps its parent alive, or holds its stdout, leaves this waiting until the test's own timeout.
	await closed;

	const guardianPid = Number(output.trim());
	assert.ok(guardianPid > 0);
	const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(guardianPid)], { encoding: "utf8" }).trim());
	assert.equal(group, guardianPid, "detached: the guardian is not in its parent's process group");

	// The parent is gone, so the guardian, which was given its pid, now cleans up.
	await until(() => hosts.calls().some((call) => call[1] === "rm"), 60_000);
	assert.deepEqual(hosts.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]]);
});

test("the guardian runs under node even when Pi is a compiled binary", () => {
	assert.equal(nodeBinary("/usr/local/bin/node"), "/usr/local/bin/node");
	assert.equal(nodeBinary("/opt/homebrew/bin/pi"), "node");
	assert.equal(nodeBinary("/opt/bun/bin/bun"), "node");
	assert.equal(nodeBinary("/opt/tools/not-node"), "node");
});

test("a guardian that cannot start does not crash the extension", async (t) => {
	const file = join(tempDir(t), "review-1a2b3c.json");
	assert.equal(spawnGuardian(file, "guardian-1", { guardMs: 50, giveUpMs: 60_000 }, "/no/such/node"), undefined);
	await sleep(200);
});
