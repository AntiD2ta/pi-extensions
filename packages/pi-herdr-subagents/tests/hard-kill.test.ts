import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { type Harness, harness, hostNameOf, untilGuarded, untilUnguarded } from "./harness.ts";
import { alive, bounded, runScript, until } from "./support.ts";

type Mode = "clean" | "reload" | "switch" | "read" | "creating" | "stuck" | "signal";

/** Run the parent harness as its own process and resolve once it is ready: its child started, or, for `creating`, being started. */
async function startParent(t: TestContext, mode?: Mode) {
	const { proc, exited } = await runScript(t, "./parent-harness.ts", ["orphan", ...(mode ? [mode] : [])]);
	return { parent: proc, exited };
}

/**
 * The guardian of the child was running when the host got the nth request of the child's start, as the host itself saw. The test
 * has to ask the host to look before the parent starts, with `h.watchGuardians()`.
 */
const assertGuardedWhenAsked = (h: Harness, call: number) => assert.equal(h.hosts.watched()[call].length, 1, "a guardian ran when the host was asked");

/** What each host is asked when a child starts, and when a child is ended, for the child `orphan` of the parent harness. */
const perHost = {
	app: {
		started: 1,
		ended: [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]],
		done: (calls: string[][]) => calls.some((call) => call[1] === "rm"),
		removal: "hc rm",
	},
	tui: {
		started: 4,
		ended: (hostName: string) => [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-orphan"]],
		done: (calls: string[][]) => calls.some((call) => call[2] === "close"),
		removal: "herdr tab close",
	},
} as const;

const endedBy = (host: "app" | "tui", hostName: string) => (host === "app" ? perHost.app.ended : perHost.tui.ended(hostName));

for (const host of ["app", "tui"] as const) {
	test(`${host}: when the parent is killed outright, the detached guardian ends its non-outlive child`, async (t) => {
		const h = harness(t, host);
		const { parent, exited } = await startParent(t);
		assert.equal(h.calls().length, perHost[host].started);
		const hostName = hostNameOf(h.calls());
		await untilGuarded(h, hostName);

		parent.kill("SIGKILL");
		await bounded(exited);
		await until(() => perHost[host].done(h.calls()));

		assert.deepEqual(h.calls().slice(perHost[host].started), endedBy(host, hostName));
		await untilUnguarded(h, hostName);
	});
}

test("after a clean shutdown the guardian stands down: the parent's exit triggers no second cleanup", async (t) => {
	const h = harness(t, "app");
	const { exited } = await startParent(t, "clean");
	await bounded(exited);
	// The guardian ends on its own once the child is let go, and only then can it be said to have done nothing.
	await untilUnguarded(h, hostNameOf(h.calls()));
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
});

test("a quit leaves no host wait behind that ignores the request to end: Pi exits before the kill that follows the request would come", async (t) => {
	const h = harness(t, "app");
	const ignored = join(h.tmp, "ignored");
	h.hosts.respond("hc wait", { sleepMs: 120_000, ignoreTerm: ignored });
	const { parent, exited } = await startParent(t, "signal");
	// The monitor's wait runs, and ignores SIGTERM: nothing but a kill ends it, so a failed assertion must not leave it running.
	await until(() => h.waitPids().length === 1);
	const [wait] = h.waitPids();
	t.after(() => {
		try {
			process.kill(wait, "SIGKILL");
		} catch {
			// It ended on its own.
		}
	});
	await until(() => existsSync(ignored));

	parent.kill("SIGTERM");
	await bounded(exited);

	await until(() => !alive(wait));
});

for (const host of ["app", "tui"] as const) {
	const after = { reload: "a reload", switch: "a switch", read: "a read of its pending result" } as const;
	for (const mode of ["reload", "switch", "read"] as const) {
		test(`${host}: a hard kill after ${after[mode]} still ends the child: its guardian outlives the runtime`, async (t) => {
			const h = harness(t, host);
			const { parent, exited } = await startParent(t, mode);
			assert.equal(h.calls().length, perHost[host].started, "nothing was asked of the host but the start");
			const hostName = hostNameOf(h.calls());
			await untilGuarded(h, hostName);

			parent.kill("SIGKILL");
			await bounded(exited);
			await until(() => perHost[host].done(h.calls()));

			assert.deepEqual(h.calls().slice(perHost[host].started), endedBy(host, hostName));
			await untilUnguarded(h, hostName);
		});
	}

	// The host refuses the removal while the parent lives, so the child is still there, and still guarded.
	for (const mode of ["stuck", "clean"] as const) {
		test(`${host}: a ${mode === "stuck" ? "stop" : "quit"} the host did not let through leaves the child to its guardian, which removes it once the host lets it`, async (t) => {
			const h = harness(t, host);
			const { removal, done } = perHost[host];
			h.hosts.respond(removal, { code: 1, stderr: "the host is busy\n" });
			const { parent, exited } = await startParent(t, mode);
			const hostName = hostNameOf(h.calls());
			await untilGuarded(h, hostName);
			const asked = () => h.calls().filter((call) => call.join(" ").startsWith(removal)).length;
			const before = asked();

			parent.kill("SIGKILL");
			await bounded(exited);
			await until(() => asked() > before);
			assert.equal(h.guardians(hostName).length, 1, "the host has not let the guardian remove it yet");
			await until(() => asked() > before + 1);

			// The host is better now.
			h.hosts.respond(removal, {});
			await untilUnguarded(h, hostName);
			assert.ok(done(h.calls()));
		});
	}
}

test("App: a parent killed while its terminal is still being made leaves none behind: the guardian finds it by name", async (t) => {
	const h = harness(t, "app");
	h.watchGuardians();
	h.hosts.respond("hc run", { gate: h.hosts.gate("run") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[1] === "run"));
	const hostName = hostNameOf(h.calls());
	assertGuardedWhenAsked(h, 0);

	parent.kill("SIGKILL");
	await bounded(exited);
	await until(() => h.calls().some((call) => call[1] === "rm"));

	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	await untilUnguarded(h, hostName);
});

test("TUI: a parent killed while the tab is still being made leaves no tab behind: the guardian finds it by the label it was made with", async (t) => {
	const h = harness(t, "tui");
	h.watchGuardians();
	h.hosts.respond("herdr tab create", { gate: h.hosts.gate("tab") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "create"));
	// The tab is made with the host name for its label, and the guardian of that name was running when the host got the request.
	const hostName = hostNameOf(h.calls());
	assertGuardedWhenAsked(h, 0);
	// The host made the tab, and Pi died before the answer reached it: the tab is there, and nobody holds its id.
	h.hosts.respond("herdr tab list", { stdout: JSON.stringify({ result: { type: "tab_list", tabs: [{ tab_id: "w1:t-orphan", label: hostName }, { tab_id: "w1:t-other", label: "orphan" }] } }) });

	parent.kill("SIGKILL");
	await bounded(exited);
	await until(() => h.calls().some((call) => call[2] === "close"));

	assert.deepEqual(h.calls().slice(1), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "list", "--workspace", "w1"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await untilUnguarded(h, hostName);
});

test("TUI: a parent killed while it closes a tab it cannot use leaves no tab behind: the tab's id was saved before it was used", async (t) => {
	const h = harness(t, "tui");
	// The tab is made, and the answer has no pane id, so the start rolls it back: the first close is held, and Pi dies in it.
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-orphan" } } }) });
	h.hosts.respond("herdr tab close", [{ gate: h.hosts.gate("close") }, {}]);
	h.watchGuardians();
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "close"));
	const hostName = hostNameOf(h.calls());
	assertGuardedWhenAsked(h, 1);

	parent.kill("SIGKILL");
	await bounded(exited);
	await until(() => h.calls().filter((call) => call[2] === "close").length === 2);

	assert.deepEqual(h.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w1:t-orphan"], ["herdr", "tab", "close", "w1:t-orphan"]], "the guardian closed the tab by its id");
	await untilUnguarded(h, hostName);
});

test("TUI: a parent killed while the agent is still starting leaves no tab behind: the guardian was told which one", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { gate: h.hosts.gate("start") });
	h.watchGuardians();
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "start"));
	const hostName = hostNameOf(h.calls());
	assertGuardedWhenAsked(h, 2);

	parent.kill("SIGKILL");
	await bounded(exited);
	await until(() => h.calls().some((call) => call[2] === "close"));

	assert.deepEqual(h.calls().slice(3), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await untilUnguarded(h, hostName);
});

test("TUI: a parent killed while the tab is being renamed leaves no tab behind: its id was saved before the rename, so the guardian needs no list", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab rename", { gate: h.hosts.gate("rename") });
	h.watchGuardians();
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "rename"));
	const hostName = hostNameOf(h.calls());
	assertGuardedWhenAsked(h, 1);

	parent.kill("SIGKILL");
	await bounded(exited);
	await until(() => h.calls().some((call) => call[2] === "close"));

	assert.deepEqual(h.calls().slice(2), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await untilUnguarded(h, hostName);
});
