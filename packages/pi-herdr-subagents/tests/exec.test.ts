import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { exec } from "../host.ts";
import { bounded, installFakeHosts, tempDir } from "./support.ts";

test("exec returns the output and exit code of the command", async (t) => {
	const hosts = installFakeHosts(t);
	hosts.respond("hc wait", { stdout: '{"reason":"status"}', stderr: "note", code: 3 });
	assert.deepEqual(await bounded(exec("hc", ["wait", "x"])), { code: 3, stdout: '{"reason":"status"}', stderr: "note", error: undefined });
});

test("exec does not wait for a descendant that keeps the output pipes open", async (t) => {
	let daemons: number[] = [];
	t.after(() => {
		for (const pid of daemons) process.kill(pid, "SIGKILL");
	});
	const hosts = installFakeHosts(t);
	hosts.respond("hc wait", { stdout: "{}", daemon: true });
	const started = Date.now();
	const result = await bounded(exec("hc", ["wait", "x"]));
	daemons = hosts.daemonPids();
	assert.equal(result.code, 0);
	assert.equal(result.stdout, "{}");
	assert.equal(daemons.length, 1, "the fake left a descendant behind");
	assert.ok(Date.now() - started < 20_000, "returned long before the 30 s descendant ended");
});

test("exec reports a command that cannot start instead of throwing", async (t) => {
	installFakeHosts(t);
	const result = await bounded(exec("no-such-binary-for-herdr-subagents", []));
	assert.equal(result.code, null);
	assert.match(result.error ?? "", /ENOENT/);
});

test("exec kills a command that outlasts its timeout", async (t) => {
	const hosts = installFakeHosts(t);
	hosts.respond("hc kill", { sleepMs: 30_000 });
	const started = Date.now();
	const result = await bounded(exec("hc", ["kill", "x"], { timeoutMs: 200 }));
	assert.match(result.error ?? "", /killed by SIGTERM/);
	assert.ok(Date.now() - started < 20_000);
});

test("exec kills outright a command that ignores the signal that asked it to end, and answers", async (t) => {
	const pidFile = join(tempDir(t), "pid");
	t.after(() => {
		// Whatever a run that did not kill it left behind.
		try {
			process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
		} catch {
			// It is gone.
		}
	});
	const script = [
		`const { writeFileSync } = require("node:fs");`,
		`writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
		`process.on("SIGTERM", () => {});`,
		"setTimeout(() => {}, 60000);",
	].join("\n");
	const started = Date.now();

	const result = await bounded(exec(process.execPath, ["-e", script], { timeoutMs: 300 }));

	assert.match(result.error ?? "", /killed by SIGKILL/);
	assert.ok(Date.now() - started < 20_000);
});
