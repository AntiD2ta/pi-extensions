import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { exec } from "../host.ts";
import { alive, bounded, installFakeHosts, tempDir, until } from "./support.ts";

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

/** The pid a process wrote, or undefined while it has written none. */
function pidIn(file: string): number | undefined {
	try {
		const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
		return pid > 1 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** A node command that ignores SIGTERM. `ready` waits until it does, and gives its pid. `termed` says whether a SIGTERM has come since. */
function stubborn(t: TestContext) {
	let dir = "";
	// This hook comes before the temp dir's own, which deletes the pid file: a run that left the command behind still ends it.
	t.after(() => {
		const pid = pidIn(join(dir, "pid"));
		try {
			if (pid !== undefined) process.kill(pid, "SIGKILL");
		} catch {
			// It is gone.
		}
	});
	dir = tempDir(t);
	const script = [
		`const { writeFileSync } = require("node:fs");`,
		`process.on("SIGTERM", () => writeFileSync(${JSON.stringify(join(dir, "termed"))}, ""));`,
		`writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));`,
		"setTimeout(() => {}, 60000);",
	].join("\n");
	return {
		args: ["-e", script],
		ready: async () => {
			await until(() => pidIn(join(dir, "pid")) !== undefined);
			return pidIn(join(dir, "pid")) as number;
		},
		termed: () => existsSync(join(dir, "termed")),
	};
}

test("exec kills outright a command that ignores the signal that asked it to end, and answers", async (t) => {
	// The timeout and the pause before the kill end when the test says so: the command ignores SIGTERM by then, however long it took to start.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const command = stubborn(t);
	const running = exec(process.execPath, command.args, { timeoutMs: 1500 });
	const pid = await command.ready();

	t.mock.timers.tick(1500);
	await until(() => command.termed());
	t.mock.timers.tick(60_000);
	const result = await bounded(running);

	assert.match(result.error ?? "", /killed by SIGKILL/);
	await until(() => !alive(pid));
});

test("exec kills outright a command that ignores an abort, which asks it to end, and answers at once", async (t) => {
	const command = stubborn(t);
	const controller = new AbortController();
	const running = exec(process.execPath, command.args, { signal: controller.signal });
	const pid = await command.ready();

	controller.abort();
	const result = await bounded(running);

	assert.match(result.error ?? "", /abort/i);
	await until(() => !alive(pid));
});

test("exec kills outright a command that ignores the signal its timeout sent, though the abort comes before the kill", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const command = stubborn(t);
	const controller = new AbortController();
	const running = exec(process.execPath, command.args, { timeoutMs: 1500, signal: controller.signal });
	const pid = await command.ready();
	t.mock.timers.tick(1500);
	await until(() => command.termed());

	controller.abort();
	await bounded(running);
	t.mock.timers.tick(60_000);

	await until(() => !alive(pid));
});

test("exec reports an argument that cannot be passed, a NUL byte, as a command that could not run instead of throwing", async (t) => {
	installFakeHosts(t);
	const result = await bounded(exec("hc", ["run", "a\0b"]));
	assert.equal(result.code, null);
	assert.match(result.error ?? "", /null bytes/);
});
