import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { harness } from "./harness.ts";
import { until } from "./support.ts";

const script = fileURLToPath(new URL("./parent-harness.ts", import.meta.url));

type Mode = "clean" | "reload" | "switch" | "creating" | "stuck";

/** Run the parent harness as its own process and resolve once it is ready: its child started, or, for `creating`, being started. */
async function startParent(t: TestContext, mode?: Mode) {
	const parent = spawn(process.execPath, ["--experimental-strip-types", script, "orphan", ...(mode ? [mode] : [])], { stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
	t.after(() => {
		parent.kill("SIGKILL");
	});
	let output = "";
	parent.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	await until(() => output.includes("ready"), 60_000);
	return { parent, exited };
}

/** What each host is asked when a child starts, and when a child is ended, for the child `orphan` of the parent harness. */
const perHost = {
	app: {
		started: 1,
		ended: [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]],
		done: (calls: string[][]) => calls.some((call) => call[1] === "rm"),
		removal: "hc rm",
	},
	tui: {
		started: 3,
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
		assert.equal(h.guards().length, 1, "the parent left its child with a guardian");
		const [hostName] = h.guards();

		parent.kill("SIGKILL");
		await exited;
		await until(() => perHost[host].done(h.calls()), 60_000);

		assert.deepEqual(h.calls().slice(perHost[host].started), endedBy(host, hostName));
		await until(() => h.guards().length === 0);
	});
}

test("after a clean shutdown the guardian stands down: the parent's exit triggers no second cleanup", async (t) => {
	const h = harness(t, "app");
	const { exited } = await startParent(t, "clean");
	await exited;
	const [run] = h.calls();
	const hostName = run[run.indexOf("--name") + 1];
	// The guardian ends on its own once it finds its file gone, and only then can it be said to have done nothing.
	await until(() => h.guardians(hostName).length === 0, 30_000);
	assert.deepEqual(h.guards(), []);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", "t-orphan"], ["hc", "rm", "t-orphan"]]);
});

for (const host of ["app", "tui"] as const) {
	for (const mode of ["reload", "switch"] as const) {
		test(`${host}: a hard kill after a ${mode} still ends the child: its guardian outlives the runtime`, async (t) => {
			const h = harness(t, host);
			const { parent, exited } = await startParent(t, mode);
			assert.equal(h.calls().length, perHost[host].started, "the reload or switch ended nothing");
			assert.equal(h.guards().length, 1);
			const [hostName] = h.guards();
			const [guardian] = h.guardians(hostName);
			assert.ok(guardian, "a guardian is running");

			parent.kill("SIGKILL");
			await exited;
			await until(() => perHost[host].done(h.calls()), 60_000);

			assert.deepEqual(h.calls().slice(perHost[host].started), endedBy(host, hostName));
			await until(() => h.guards().length === 0);
		});
	}

	// The host refuses the removal while the parent lives, so the child is still there, and still guarded.
	for (const mode of ["stuck", "clean"] as const) {
		test(`${host}: a ${mode === "stuck" ? "stop" : "quit"} the host did not let through leaves the child to its guardian, which removes it once the host lets it`, async (t) => {
			const h = harness(t, host);
			const { removal, done } = perHost[host];
			h.hosts.respond(removal, { code: 1, stderr: "the host is busy\n" });
			const { parent, exited } = await startParent(t, mode);
			assert.equal(h.guards().length, 1, "the child is still guarded");
			const asked = () => h.calls().filter((call) => call.join(" ").startsWith(removal)).length;
			const before = asked();

			parent.kill("SIGKILL");
			await exited;
			await until(() => asked() > before, 60_000);
			assert.equal(h.guards().length, 1, "the host has not let the guardian remove it yet");
			await until(() => asked() > before + 1, 60_000);

			// The host is better now.
			h.hosts.respond(removal, {});
			await until(() => h.guards().length === 0, 60_000);
			assert.ok(done(h.calls()));
		});
	}
}

test("App: a parent killed while its terminal is still being made leaves none behind: the guardian finds it by name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { gate: h.hosts.gate("run") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[1] === "run"));
	const [hostName] = h.guards();
	assert.ok(hostName, "a guardian was started before the host was asked for anything");
	assert.equal(h.calls()[0][h.calls()[0].indexOf("--name") + 1], hostName);

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[1] === "rm"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	await until(() => h.guards().length === 0);
});

test("TUI: a parent killed while the tab is still being made leaves no tab behind: the guardian finds it by the label it was made with", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab create", { gate: h.hosts.gate("tab") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "create"));
	const [hostName] = h.guards();
	assert.ok(hostName, "a guardian was started before the host was asked for anything");
	const create = h.calls()[0];
	assert.equal(create[create.indexOf("--label") + 1], hostName, "the tab is made with the host name for its label");
	// The host made the tab, and Pi died before the answer reached it: the tab is there, and nobody holds its id.
	h.hosts.respond("herdr tab list", { stdout: JSON.stringify({ result: { type: "tab_list", tabs: [{ tab_id: "w1:t-orphan", label: hostName }, { tab_id: "w1:t-other", label: "orphan" }] } }) });

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[2] === "close"), 60_000);

	assert.deepEqual(h.calls().slice(1), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "list", "--workspace", "w1"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await until(() => h.guards().length === 0);
});

test("TUI: a parent killed while it closes a tab it cannot use leaves no tab behind: the tab's id was saved before it was used", async (t) => {
	const h = harness(t, "tui");
	// The tab is made, and the answer has no pane id, so the start rolls it back: the first close is held, and Pi dies in it.
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-orphan" } } }) });
	h.hosts.respond("herdr tab close", [{ gate: h.hosts.gate("close") }, {}]);
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "close"));
	const [hostName] = h.guards();
	assert.ok(hostName);

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().filter((call) => call[2] === "close").length === 2, 60_000);

	assert.deepEqual(h.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w1:t-orphan"], ["herdr", "tab", "close", "w1:t-orphan"]], "the guardian closed the tab by its id");
	await until(() => h.guards().length === 0);
});

test("TUI: a parent killed while the agent is still starting leaves no tab behind: the guardian was told which one", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { gate: h.hosts.gate("start") });
	const { parent, exited } = await startParent(t, "creating");
	await until(() => h.calls().some((call) => call[2] === "start"));
	const [hostName] = h.guards();
	assert.ok(hostName);

	parent.kill("SIGKILL");
	await exited;
	await until(() => h.calls().some((call) => call[2] === "close"), 60_000);

	assert.deepEqual(h.calls().slice(2), [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-orphan"]]);
	await until(() => h.guards().length === 0);
});
