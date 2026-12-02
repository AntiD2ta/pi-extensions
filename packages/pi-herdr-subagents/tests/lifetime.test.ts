import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { childOf, type Harness, harness, startParams } from "./harness.ts";
import { assistant, toolUse, until, user, writeSession } from "./support.ts";

const appStop = [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]];
const tuiStop = (hostName: string) => [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", "w1:t-review"]];

test("App: stop kills the terminal, removes it, and keeps the session dir", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;

	const result = await h.call({ action: "stop", name: "review" });

	assert.deepEqual(h.calls().slice(before), appStop);
	assert.equal(childOf(result).status, "stopped");
	assert.ok(existsSync(child.sessionDir), "the session dir holds the result and stays");
	assert.match(result.content[0].text, /Stopped "review"/);
	assert.ok(result.content[0].text.includes(child.sessionDir));
});

test("TUI: stop sends ctrl+d, then closes the tab", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	const before = h.calls().length;
	const result = await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.calls().slice(before), tuiStop(child.hostName));
	assert.equal(childOf(result).status, "stopped");
});

test("nothing deletes the session dir of a child: stop and quit leave it", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const stopped = childOf(await h.call({ ...startParams, name: "stopped" }));
	await h.call({ action: "stop", name: "stopped" });
	const quitting = childOf(await h.call({ ...startParams, name: "quitting" }));

	await h.shutdown("quit");

	assert.deepEqual(h.sessionDirs().sort(), [stopped.sessionDir, quitting.sessionDir].sort());
	assert.ok(existsSync(stopped.sessionDir) && existsSync(quitting.sessionDir));
});

test("stop twice does nothing the second time", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	const calls = h.calls().length;
	const again = await h.call({ action: "stop", name: "review" });
	assert.equal(h.calls().length, calls);
	assert.match(again.content[0].text, /already stopped/);
});

test("stop ends an outlive child too, because the parent asked", async (t) => {
	const h = harness(t, "app");
	await h.call({ ...startParams, outlive: true });
	const before = h.calls().length;
	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.calls().slice(before), appStop);
});

const removal = {
	app: { command: "hc rm", missing: { code: 3, stderr: '{"error":{"kind":"not_found","message":"no terminal t-review"}}' }, other: { code: 1, stderr: "the terminal is still running\n" } },
	tui: { command: "herdr tab close", missing: { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' }, other: { code: 1, stderr: "server busy\n" } },
} as const;

const ending = {
	app: { command: "hc kill", missing: { code: 3, stderr: "not found\n" } },
	tui: { command: "herdr agent send-keys", missing: { code: 1, stderr: '{"error":{"code":"agent_not_found"}}' } },
} as const;

for (const host of ["app", "tui"] as const) {
	test(`${host}: stop is silent about a record the host has already removed, and about a child that already ended`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].missing);
		h.hosts.respond(ending[host].command, ending[host].missing);
		const result = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(result).status, "stopped");
		assert.doesNotMatch(result.content[0].text, /problems|Could not/);
		assert.equal(result.isError, undefined);
	});

	test(`${host}: a command that is not found is no removal: words alone do not say the host has nothing`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		// The shell cannot find the binary: exit 127, and not the host's own answer that the child is gone.
		h.hosts.respond(removal[host].command, { code: 127, stderr: `sh: ${host === "app" ? "hc" : "herdr"}: command not found\n` });
		const failed = await h.call({ action: "stop", name: "review" });
		assert.equal(failed.isError, true);
		assert.match(failed.content[0].text, new RegExp(`Could not stop "review"[\\s\\S]*- ${removal[host].command} failed: .*command not found`));
		assert.equal(childOf(failed).status, "pending", "still running");
	});

	test(`${host}: the other host's way of saying "not found" is no removal here`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		// hc says it with exit 3, and herdr with an error code. Neither says it for the other.
		const lookalike = host === "app" ? { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' } : { code: 3, stderr: "not found\n" };
		h.hosts.respond(removal[host].command, lookalike);
		const failed = await h.call({ action: "stop", name: "review" });
		assert.equal(failed.isError, true);
		assert.match(failed.content[0].text, new RegExp(`Could not stop "review"[\\s\\S]*- ${removal[host].command} failed: `));
		assert.equal(childOf(failed).status, "pending", "still running");
	});

	test(`${host}: a stop whose removal failed does not count: the child stays running and listed, and stop tries again`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		h.hosts.respond(removal[host].command, removal[host].other);

		const failed = await h.call({ action: "stop", name: "review" });

		assert.equal(failed.isError, true);
		assert.match(failed.content[0].text, new RegExp(`Could not stop "review"[\\s\\S]*- ${removal[host].command} failed: `));
		assert.equal(childOf(failed).status, "pending", "still running");
		assert.match((await h.call({ action: "list" })).content[0].text, /^- review: pending/);
		assert.ok((await h.endedByGuard()).length > 0, "and still guarded, so a dead parent cannot leave it running");

		// The host is better now.
		h.hosts.respond(removal[host].command, {});
		const again = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(again).status, "stopped");
		assert.match((await h.call({ action: "list" })).content[0].text, /No running subagents/);
		assert.deepEqual(h.guards(), [], "nothing left to guard");
	});

	test(`${host}: a quit whose removal failed leaves the child guarded, for its guardian to finish`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await h.call({ ...startParams, name: "second" });
		h.hosts.respond(host === "app" ? "hc rm|second" : "herdr tab close|w1:t-second", removal[host].other);

		await h.shutdown("quit");

		// Only the child that could not be removed is still guarded, and its guardian ends it once Pi is gone.
		const cleaned = await h.endedByGuard();
		assert.ok(cleaned.length > 0 && cleaned.every((call) => call.join(" ").includes("second") || call.includes("w1:t-second")), JSON.stringify(cleaned));
		assert.equal(h.guards().length, 1, "the guard stays until the child is removed");
	});
}

test("what the host said about a failed stop is cut, so a flood of output does not reach the model", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc rm", { code: 1, stderr: "e".repeat(5000) });
	const failed = await h.call({ action: "stop", name: "review" });
	const line = failed.content[0].text.split("\n").find((text) => text.startsWith("- hc rm failed: ")) ?? "";
	assert.equal(line.length, "- ".length + 301, "the warning is 300 characters and an ellipsis");
	assert.ok(line.endsWith("…"));
});

test("stop only works on children this session started", async (t) => {
	const h = harness(t, "app");
	await assert.rejects(h.call({ action: "stop", name: "ghost" }), /no child named "ghost" in this session\. Known: none/);
	await assert.rejects(h.call({ action: "stop" }), /stop requires name/);
	assert.deepEqual(h.calls(), []);
});

test("a stopped child cannot be steered", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	await assert.rejects(h.call({ action: "steer", name: "review", message: "more" }), /"review" is stopped/);
});

test("list shows each child's host, place, session dir, outlive flag and last known status", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "other", outlive: true, profiles: [] }));
	writeSession(first.sessionDir, [user("x"), assistant("done", "stop")]);
	await h.call({ action: "result", name: "review" });
	await h.call({ action: "stop", name: "other" });

	const result = await h.call({ action: "list", all: true });

	assert.equal(
		result.content[0].text,
		[
			`- review: complete, App terminal t-review, tools: read,grep,find,ls, outlive: false, session dir: ${first.sessionDir}`,
			`- other: stopped, App terminal t-other, tools: none, outlive: true, session dir: ${second.sessionDir}`,
		].join("\n"),
	);
	assert.deepEqual(result.details.children?.map((child) => [child.name, child.status]), [["review", "complete"], ["other", "stopped"]]);
});

test("list names the TUI tab and pane", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	assert.equal(
		(await h.call({ action: "list" })).content[0].text,
		`- review: pending, Herdr tab w1:t-review, pane w1:p-review, tools: read,grep,find,ls, outlive: false, session dir: ${child.sessionDir}`,
	);
});

/** Start `count` children that outlive Pi, which need no guardian, and stop the named ones. */
async function crowd(h: Harness, count: number, stopped: number[] = []) {
	for (let index = 0; index < count; index++) await h.call({ ...startParams, name: `child${String(index).padStart(2, "0")}`, outlive: true, profiles: [] });
	for (const index of stopped) await h.call({ action: "stop", name: `child${String(index).padStart(2, "0")}` });
}

const rowNames = (text: string) => text.split("\n").flatMap((line) => (line.startsWith("- ") ? [line.slice(2, line.indexOf(":"))] : []));

test("list pages the running children first and then the stopped, says how many it left out and how to go on, and every record stays reachable", async (t) => {
	const h = harness(t, "app");
	await crowd(h, 25, [0, 1, 2]);

	const first = await h.call({ action: "list", all: true });
	const firstRows = rowNames(first.content[0].text);
	assert.equal(firstRows.length, 20, "a page is twenty records");
	assert.deepEqual(firstRows, Array.from({ length: 20 }, (_, index) => `child${String(index + 3).padStart(2, "0")}`), "the running ones come first");
	assert.match(first.content[0].text, /\nShowing 1-20 of 25, 5 not shown\. List again with all: true and offset: 20 to go on\.$/);
	assert.equal(first.details.children?.length, 20, "and details hold the page, not the list");

	const second = await h.call({ action: "list", all: true, offset: 20 });
	assert.deepEqual(rowNames(second.content[0].text), ["child23", "child24", "child00", "child01", "child02"], "the last running ones, then the stopped");
	assert.match(second.content[0].text, /\nShowing 21-25 of 25, 20 not shown\.$/, "nothing is left to go on to");
	assert.deepEqual(second.details.children?.map((child) => child.status), ["pending", "pending", "stopped", "stopped", "stopped"]);

	const reached = [...firstRows, ...rowNames(second.content[0].text)];
	assert.equal(new Set(reached).size, 25, "every record was on one page, and on only one");
});

test("list without all: true pages the running children alone, and says nothing of the stopped when some run", async (t) => {
	const h = harness(t, "app");
	await crowd(h, 23, [0]);

	const first = await h.call({ action: "list" });
	assert.equal(rowNames(first.content[0].text).length, 20);
	assert.match(first.content[0].text, /\nShowing 1-20 of 22, 2 not shown\. List again with offset: 20 to go on\.$/);

	const second = await h.call({ action: "list", offset: 20 });
	assert.deepEqual(rowNames(second.content[0].text), ["child21", "child22"]);
});

test("a list that fits one page has no footer, and an offset past the end says how many records there are", async (t) => {
	const h = harness(t, "app");
	await crowd(h, 3);
	const text = (await h.call({ action: "list" })).content[0].text;
	assert.equal(rowNames(text).length, 3);
	assert.ok(!text.includes("Showing"), text);

	const past = await h.call({ action: "list", offset: 7 });
	assert.equal(past.content[0].text, "No record at offset 7: the list has 3.");
	assert.deepEqual(past.details.children, []);
});

test("a page of list is bounded in text and in details, however long the rows and the notes", async (t) => {
	const h = harness(t, "app");
	await crowd(h, 30);
	const text = (await h.call({ action: "list" })).content[0].text;
	assert.ok(Buffer.byteLength(text) <= 20 * 504 + 200, `${Buffer.byteLength(text)} bytes`);
	assert.ok(text.split("\n").length <= 22);
});

test("the offset of list is a whole number from zero", (t) => {
	const parameters = harness(t, "app").tool?.parameters as { properties: { offset?: { type: string; minimum?: number } } } | undefined;
	assert.deepEqual([parameters?.properties.offset?.type, parameters?.properties.offset?.minimum], ["integer", 0]);
});

test("a row of list is cut when it is too long, and the full record stays in details", async (t) => {
	const h = harness(t, "app");
	const tools = Array.from({ length: 60 }, (_, index) => `tool_number_${index}`);
	writeFileSync(join(h.agentDir, "subagent-profiles.json"), JSON.stringify({ profiles: { wide: { tools } } }));
	await h.call({ ...startParams, profiles: ["wide"] });
	const other = childOf(await h.call({ ...startParams, name: "other", profiles: [] }));

	const result = await h.call({ action: "list" });
	const [wide, plain] = result.content[0].text.split("\n");
	assert.equal(wide.length, 501, "500 characters and an ellipsis");
	assert.ok(wide.endsWith("…"));
	assert.ok(wide.startsWith("- review: pending, App terminal t-review, tools: tool_number_0,"));
	assert.equal(plain.includes(other.sessionDir), true, "a row of ordinary length is whole");
	assert.deepEqual(result.details.children?.[0].tools, tools);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: ending the session cleans up every child except the outlive one`, async (t) => {
		const h = harness(t, host);
		const first = childOf(await h.call(startParams));
		const second = childOf(await h.call({ ...startParams, name: "second" }));
		await h.call({ ...startParams, name: "keeper", outlive: true });
		const before = h.calls().length;

		await h.shutdown();

		const calls = h.calls().slice(before);
		assert.equal(calls.length, 4, "two commands for each of the two children, none for the outlive one");
		const forChild = (name: string, hostName: string) => calls.filter((call) => call.some((arg) => arg === hostName || arg === `t-${name}` || arg === `w1:t-${name}`));
		const stop = (name: string, hostName: string) => (host === "app" ? [["hc", "kill", `t-${name}`], ["hc", "rm", `t-${name}`]] : [["herdr", "agent", "send-keys", hostName, "ctrl+d"], ["herdr", "tab", "close", `w1:t-${name}`]]);
		assert.deepEqual(forChild("review", first.hostName), stop("review", first.hostName));
		assert.deepEqual(forChild("second", second.hostName), stop("second", second.hostName));
		assert.deepEqual(h.guards(), []);
		const listed = (await h.call({ action: "list", all: true })).details.children?.map((child) => [child.name, child.status]);
		assert.deepEqual(listed, [["keeper", "pending"], ["review", "stopped"], ["second", "stopped"]]);
	});

	test(`${host}: ending the session twice, or after stop, does not clean up again`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await h.call({ action: "stop", name: "review" });
		const calls = h.calls().length;
		await h.shutdown();
		await h.shutdown();
		assert.equal(h.calls().length, calls);
	});
}

test("ending the session survives a cleanup command that fails, and the child that could not be ended stays listed", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	h.hosts.respond("hc kill", { code: 1, stderr: "the core is restarting" });
	await h.shutdown();
	assert.deepEqual(h.calls().slice(-2), appStop);
	assert.deepEqual((await h.endedByGuard()).slice(0, 1), [["hc", "kill", "t-review"]], "it is still its guardian's to end");
});

test("a guardian is given exactly the running children it must end: not the outlive ones, and not the stopped ones", async (t) => {
	const h = harness(t, "app");
	assert.deepEqual(h.guards(), [], "nothing is guarded before the first child");
	await h.call({ ...startParams, name: "keeper", outlive: true });
	assert.deepEqual(h.guards(), [], "an outlive child is never guarded");
	const review = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "second" }));
	assert.deepEqual(h.guards(), [review.hostName, second.hostName].sort(), "one guard, and so one guardian, per child");
	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.guards(), [second.hostName]);

	assert.deepEqual(await h.endedByGuard(), [["hc", "kill", "t-second"], ["hc", "rm", "t-second"]]);
});

test("every guarded child has a guardian process of its own, and it ends once the child is removed", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "second" }));
	await until(() => h.guardians(first.hostName).length === 1 && h.guardians(second.hostName).length === 1);
	assert.notEqual(h.guardians(first.hostName)[0], h.guardians(second.hostName)[0]);

	await h.call({ action: "stop", name: "review" });

	await until(() => h.guardians(first.hostName).length === 0, 30_000);
	assert.equal(h.guardians(second.hostName).length, 1, "the other child's guardian is not affected");
});

test("a stopped child's guardian ends without asking the host anything", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	await until(() => h.guardians(child.hostName).length === 1);
	await h.call({ action: "stop", name: "review" });
	const calls = h.hosts.calls().length;

	await until(() => h.guardians(child.hostName).length === 0, 30_000);

	assert.equal(h.hosts.calls().length, calls);
});

test("the guard goes when the last guarded child does", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	assert.deepEqual(h.guards(), []);
});

test("TUI: the guardian closes the tab and exits the agent of a child it must end", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	assert.deepEqual(await h.endedByGuard(), tuiStop(child.hostName));
});

test("a child is guarded before the TUI makes its tab, and the guard learns the tab as soon as it exists", async (t) => {
	const h = harness(t, "tui");
	const tab = h.hosts.gate("tab");
	const start = h.hosts.gate("start");
	h.hosts.respond("herdr tab create", { gate: tab, stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review" }, root_pane: { pane_id: "w1:p-review" } } }) });
	h.hosts.respond("herdr agent start", { gate: start });
	const starting = h.call(startParams);
	// A failed assertion must not leave the start held, because the test's cleanup waits for it.
	try {
		await until(() => h.calls().some((call) => call[2] === "create"));
		assert.ok(!h.calls().some((call) => call[2] === "start"), "no agent has been started yet");
		const [hostName] = h.guards();
		assert.ok(hostName, "the guard was there when the host was first asked");
		assert.deepEqual((await h.endedByGuard()).map((call) => call.slice(2).join(" ")), [`send-keys ${hostName} ctrl+d`], "the tab does not exist yet, so only the agent's name can be used");

		h.hosts.open(tab);
		await until(() => h.calls().some((call) => call[2] === "start"));
		assert.deepEqual((await h.endedByGuard()).map((call) => call.slice(2).join(" ")), [`send-keys ${hostName} ctrl+d`, "close w1:t-review"], "the tab it opened is guarded too");
	} finally {
		h.hosts.open(tab);
		h.hosts.open(start);
	}
	await starting;
});

test("App: a child is guarded before the host makes its terminal, and found by name until the address is known", async (t) => {
	const h = harness(t, "app");
	const run = h.hosts.gate("run");
	h.hosts.respond("hc run", { gate: run, stdout: '{"address":"t-review"}' });
	const starting = h.call(startParams);
	try {
		await until(() => h.calls().some((call) => call[1] === "run"));
		const [hostName] = h.guards();
		assert.ok(hostName, "the guard was there when the host was first asked");
		assert.deepEqual(await h.endedByGuard(), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	} finally {
		h.hosts.open(run);
	}
	await starting;

	assert.deepEqual(await h.endedByGuard(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]], "then by the address the host gave");
});

test("reading a pending result leaves the child guarded", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	writeSession(child.sessionDir, [user("x"), toolUse()]);
	await h.call({ action: "result", name: "review" });
	assert.equal(h.guards().length, 1);
});
