import assert from "node:assert/strict";
import test from "node:test";

import { type ChildRef, hostOps } from "../host.ts";
import { type FakeHosts, installFakeHosts, setEnv } from "./support.ts";

/** What the host was asked, as a person would type it. */
const asked = (hosts: FakeHosts) => hosts.calls().map((call) => call.join(" "));

const app: ChildRef = { host: "app", name: "review", hostName: "review-1a2b3c", address: "t-review" };
const tui: ChildRef = { host: "tui", name: "fix", hostName: "fix-4d5e6f", tabId: "w1:t-fix", paneId: "w1:p-fix" };
const lost: ChildRef = { host: "tui", name: "fix", hostName: "fix-4d5e6f" };

test("App: the commands that remove a child by hand are the ones the cleanup runs", async (t) => {
	const hosts = installFakeHosts(t);
	assert.deepEqual(await hostOps("app").cleanup(app), []);
	assert.equal(hostOps("app").manualCleanup(app), asked(hosts).join(", then "));
	assert.equal(hostOps("app").manualCleanup({ ...app, address: undefined }), "hc kill review-1a2b3c, then hc rm review-1a2b3c", "a terminal that has no address is found by its name");
});

test("TUI: the commands that remove a child by hand are the ones the cleanup runs", async (t) => {
	const hosts = installFakeHosts(t);
	assert.deepEqual(await hostOps("tui").cleanup(tui), []);
	assert.equal(hostOps("tui").manualCleanup(tui), asked(hosts).join(", then "));
});

for (const workspace of ["w1", undefined]) {
	test(`TUI: a tab with no known id is found with the same list the cleanup asks for, in the workspace the child's tab was made in${workspace ? "" : ", and in none when none was named"}`, async (t) => {
		const hosts = installFakeHosts(t);
		// The Pi that cleans up runs in another workspace, which tells nothing about where the child's tab is.
		setEnv(t, { HERDR_WORKSPACE_ID: "w9" });
		const child = { ...lost, workspaceId: workspace };
		hosts.respond("herdr tab list", { stdout: JSON.stringify({ result: { tabs: [{ tab_id: "w1:t-fix", label: "fix-4d5e6f" }] } }) });
		assert.deepEqual(await hostOps("tui").cleanup(child), []);

		const [sendKeys, list, close] = asked(hosts);
		assert.equal(list, workspace ? "herdr tab list --workspace w1" : "herdr tab list");
		assert.equal(close, "herdr tab close w1:t-fix");
		assert.equal(hostOps("tui").manualCleanup(child), `${sendKeys}, then ${list}, then herdr tab close <tab id> for the tab labelled fix-4d5e6f`);
	});
}

test("a cleanup that is told to stop runs no command, and says so", async (t) => {
	const hosts = installFakeHosts(t);
	for (const child of [app, tui]) {
		const [warning] = await hostOps(child.host).cleanup(child, false, () => false);
		assert.match(warning, /another guardian has the child now/);
	}
	assert.deepEqual(hosts.calls(), []);
});
