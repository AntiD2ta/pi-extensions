import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { CHILD_ENTRY } from "../children.ts";
import { childOf, type Harness, harness, hostNameOf, startParams, untilGuarded, untilUnguarded, wideProfile } from "./harness.ts";
import { assistant, bounded, until, user, writeSession } from "./support.ts";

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
		const { hostName } = childOf(failed);

		// The host is better now.
		h.hosts.respond(removal[host].command, {});
		const again = await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(again).status, "stopped");
		assert.match((await h.call({ action: "list" })).content[0].text, /No running subagents/);
		await untilUnguarded(h, hostName);
	});

	test(`${host}: a quit whose removal failed leaves the child with its guardian, to finish once Pi is gone`, async (t) => {
		const h = harness(t, host);
		const first = childOf(await h.call(startParams));
		const second = childOf(await h.call({ ...startParams, name: "second" }));
		h.hosts.respond(host === "app" ? "hc rm|second" : "herdr tab close|w1:t-second", removal[host].other);

		await h.shutdown("quit");

		// The child that was removed needs no guardian. The one that could not be removed keeps its own: the hard-kill tests show what it does once Pi is gone.
		await untilUnguarded(h, first.hostName);
		await untilGuarded(h, second.hostName);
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

test("list shows each child's host, place, model, session dir, outlive flag and last known status", async (t) => {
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
			`- review: complete, App terminal t-review, tools: read,grep,find,ls, outlive: false, harness: Herdr App, model: provider/model, session dir: ${first.sessionDir}`,
			`- other: stopped, App terminal t-other, tools: none, outlive: true, harness: Herdr App, model: provider/model, session dir: ${second.sessionDir}`,
		].join("\n"),
	);
	assert.deepEqual(result.details.children?.map((child) => [child.name, child.status]), [["review", "complete"], ["other", "stopped"]]);
});

test("list names the TUI tab and pane", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call(startParams));
	assert.equal(
		(await h.call({ action: "list" })).content[0].text,
		`- review: pending, Herdr tab w1:t-review, pane w1:p-review, tools: read,grep,find,ls, outlive: false, harness: Herdr TUI, model: provider/model, session dir: ${child.sessionDir}`,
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

test("a page of list holds no steering text in its details, which is as long as the parent made it: the count of messages stands for it", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	const long = "m".repeat(50_000);
	for (let index = 0; index < 3; index++) await h.call({ action: "steer", name: "review", message: long });

	const listed = await h.call({ action: "list" });

	assert.ok(JSON.stringify(listed.details).length < 5_000, `${JSON.stringify(listed.details).length} bytes of details`);
	const [child] = listed.details.children ?? [];
	assert.deepEqual([child.name, child.round, child.steered], ["review", 3, 3]);
	assert.ok(!("steers" in child) && !("hostNote" in child));
});

test("the offset of list is a whole number from zero", (t) => {
	const parameters = harness(t, "app").tool?.parameters as { properties: { offset?: { type: string; minimum?: number } } } | undefined;
	assert.deepEqual([parameters?.properties.offset?.type, parameters?.properties.offset?.minimum], ["integer", 0]);
});

/** A tool list as long as a profile file can make it, and a working directory as deep as a path can be. */
async function wideChild(h: Harness) {
	const tools = wideProfile(h);
	const deep = join(h.cwd, "d".repeat(200), "d".repeat(200), "d".repeat(200));
	mkdirSync(deep, { recursive: true });
	return { tools, deep, started: await h.call({ ...startParams, profiles: ["wide"], cwd: deep }) };
}

/** What each host makes for a child whose place is as long as a host may make it. */
const longPlace = {
	app: { command: "hc run|review", answer: { address: `t-${"a".repeat(600)}` }, shown: "App terminal t-aaaa" },
	tui: { command: "herdr tab create|review", answer: { result: { tab: { tab_id: `w1:t-${"a".repeat(600)}` }, root_pane: { pane_id: "w1:p-review" } } }, shown: "Herdr tab w1:t-aaaa" },
} as const;

for (const host of ["app", "tui"] as const) {
	test(`${host}: a row of list is at most 500 bytes however long its parts are: the place and the end of the row are cut, never the tools, which are the names the details show`, async (t) => {
		const h = harness(t, host);
		h.hosts.respond(longPlace[host].command, { stdout: JSON.stringify(longPlace[host].answer) });
		await wideChild(h);
		const other = childOf(await h.call({ ...startParams, name: "other", profiles: [] }));

		const listing = await h.call({ action: "list" });
		const [wide, plain] = listing.content[0].text.split("\n");
		const [listed] = listing.details.children ?? [];

		assert.ok(Buffer.byteLength(wide) <= 500, `${Buffer.byteLength(wide)} bytes`);
		assert.ok(wide.endsWith("…"), "the row says it was cut");
		assert.ok(wide.startsWith(`- review: pending, ${longPlace[host].shown}`));
		assert.equal(listed.tools.at(-1), "…", "the details cut the list");
		assert.ok(wide.includes(`, tools: ${listed.tools.join(",")}, outlive: false`), "and the row shows the same names, whole, with the same cut");
		assert.equal(plain.includes(other.sessionDir), true, "a row of ordinary length is whole");
	});
}

test("the tools of a child, and its paths, are cut to a size in a reply that starts it and in the details of list, where the full record does not stay", async (t) => {
	const h = harness(t, "app");
	const { tools, deep, started } = await wideChild(h);

	const text = started.content[0].text;
	assert.ok(text.includes("Tools: tool_number_0,tool_number_1,"), "the start of the list is shown");
	assert.ok(!text.includes("tool_number_59"), "and not the end of it");
	assert.ok(text.includes("…"), "and it says it was cut");
	assert.deepEqual(childOf(started).tools, tools, "the record of the child itself is whole");

	const listing = await h.call({ action: "list" });
	const [listed] = listing.details.children ?? [];
	// One list of names, whole ones that fit and the mark of the cut, whichever way it is shown.
	const names = listed.tools.join(",");
	assert.ok(text.includes(`Tools: ${names}.`), "the reply to start names the tools the details of list do");
	assert.ok(listing.content[0].text.includes(`tools: ${names},`), "and so does the row of list");
	assert.ok(Buffer.byteLength(names) <= 300, `${Buffer.byteLength(names)} bytes`);
	const ellipsis = Buffer.byteLength("…");
	assert.ok(Array.isArray(listed.tools), "the tools are a list of names, as in the record");
	assert.deepEqual(listed.tools.slice(0, 3), ["tool_number_0", "tool_number_1", "tool_number_2"], "whole names, from the start");
	assert.equal(listed.tools.at(-1), "…", "and the cut is shown");
	const shown = listed.tools.slice(0, -1);
	assert.deepEqual(shown, tools.slice(0, shown.length), "what is shown is the start of the list, with no name cut in two");
	const row = (names: string[]) => Buffer.byteLength(`${names.join(",")},…`);
	assert.ok(row(shown) <= 300, "the names and the mark of the cut take 300 bytes at most, as a row shows them");
	assert.ok(shown.length < tools.length && row(tools.slice(0, shown.length + 1)) > 300, "and as many as fit are shown");
	assert.ok(deep.length > 600);
	assert.equal(Buffer.byteLength(listed.cwd), 500 + ellipsis, "a path is cut at the size of a row");
	assert.ok(JSON.stringify(listed).length < 2_000, `${JSON.stringify(listed).length} bytes for one child`);
});

test("a long model name is cut in the record, in the reply to start, in a row and in the details of list, the row still shows every tool, and the child gets the whole name", async (t) => {
	const h = harness(t, "app");
	const tools = wideProfile(h);
	const model = `provider/${"m".repeat(5000)}`;
	const started = await h.call({ ...startParams, profiles: ["wide"], model });

	const shown = childOf(started).model ?? "";
	assert.ok(shown.startsWith("provider/mmm") && Buffer.byteLength(shown) <= 100 + Buffer.byteLength("…"), `${Buffer.byteLength(shown)} bytes`);
	assert.ok(started.content[0].text.includes(`Model: ${shown}.`));
	assert.ok(h.calls()[0].includes(model), "the launch has the model as it was asked for");
	const listing = await h.call({ action: "list" });
	const [row] = listing.content[0].text.split("\n");
	const [listed] = listing.details.children ?? [];
	assert.equal(listed.model, shown);
	assert.ok(Buffer.byteLength(row) <= 500, `${Buffer.byteLength(row)} bytes`);
	assert.ok(row.includes(`, tools: ${listed.tools.join(",")}, outlive: false, harness: Herdr App, model: provider/mmm`), "every tool the details show, then the harness and the start of the model");
	assert.ok(tools.length > listed.tools.length - 1, "the tools were cut as before");
});

test("a record from before the model was kept has none to show, and a row and the reply to steer leave it out", async (t) => {
	const h = harness(t, "app");
	await h.start();
	await h.call(startParams);
	await h.shutdown("reload");
	for (const entry of h.session.entries) {
		if (entry.customType === CHILD_ENTRY) delete (entry.data as { child: Record<string, unknown> }).child.model;
	}

	const next = h.load();
	await next.start("reload");
	const row = (await next.call({ action: "list" })).content[0].text;
	assert.ok(row.includes(", outlive: false, harness: Herdr App, session dir: "), row);
	assert.ok(!row.includes("model"));
	assert.match((await next.call({ action: "steer", name: "review", message: "more" })).content[0].text, /^Sent to "review" \(id [\w-]+, round 1\)\. Harness: Herdr App\. Its next result/);
});

test("a child with no tools shows none, in a reply and in the details", async (t) => {
	const h = harness(t, "app");
	const started = await h.call({ ...startParams, profiles: [] });
	assert.match(started.content[0].text, /Tools: none\./);
	assert.deepEqual(((await h.call({ action: "list" })).details.children ?? [])[0].tools, []);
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
		await untilUnguarded(h);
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
	const child = childOf(await h.call(startParams));
	h.hosts.respond("hc kill", { code: 1, stderr: "the core is restarting" });
	await h.shutdown();
	assert.deepEqual(h.calls().slice(-2), appStop);
	await untilGuarded(h, child.hostName);
});

test("a guardian is given exactly the running children it must end: not the outlive ones, and not the stopped ones", async (t) => {
	const h = harness(t, "app");
	assert.deepEqual(h.guardians(), [], "nothing is guarded before the first child");
	const keeper = childOf(await h.call({ ...startParams, name: "keeper", outlive: true }));
	assert.deepEqual(h.guardians(keeper.hostName), [], "an outlive child is never guarded");
	const review = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "second" }));
	await untilGuarded(h, review.hostName);
	await untilGuarded(h, second.hostName);
	assert.equal(h.guardians().length, 2, "one guardian per child that must end with Pi");
	await h.call({ action: "stop", name: "review" });
	await untilUnguarded(h, review.hostName);
	assert.equal(h.guardians(second.hostName).length, 1);
});

test("every guarded child has a guardian process of its own, and it ends once the child is removed", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const second = childOf(await h.call({ ...startParams, name: "second" }));
	await until(() => h.guardians(first.hostName).length === 1 && h.guardians(second.hostName).length === 1);
	assert.notEqual(h.guardians(first.hostName)[0], h.guardians(second.hostName)[0]);

	await h.call({ action: "stop", name: "review" });

	await until(() => h.guardians(first.hostName).length === 0);
	assert.equal(h.guardians(second.hostName).length, 1, "the other child's guardian is not affected");
});

test("a stopped child's guardian ends without asking the host anything", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	await until(() => h.guardians(child.hostName).length === 1);
	await h.call({ action: "stop", name: "review" });
	const calls = h.hosts.calls().length;

	await until(() => h.guardians(child.hostName).length === 0);

	assert.equal(h.hosts.calls().length, calls);
});

test("no guardian is left when the last guarded child is removed", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ action: "stop", name: "review" });
	await untilUnguarded(h);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a child is guarded before the host makes anything for it, by a guardian of its own`, async (t) => {
		const h = harness(t, host);
		// The host itself looks, as the request reaches it, for the guardians that run then.
		h.watchGuardians();
		const first = h.hosts.gate("first");
		const answer = host === "app" ? { address: "t-review" } : { result: { tab: { tab_id: "w1:t-review" }, root_pane: { pane_id: "w1:p-review" } } };
		h.hosts.respond(host === "app" ? "hc run" : "herdr tab create", { gate: first, stdout: JSON.stringify(answer) });
		const starting = h.call(startParams);
		// A failed assertion must not leave the start held, because the test's cleanup waits for it.
		try {
			await until(() => h.calls().length === 1);
			// The host is held in the middle of making the child, and a guardian ran when the request reached it.
			const [guardians] = h.hosts.watched();
			assert.equal(guardians.length, 1);
			assert.deepEqual(h.guardians(hostNameOf(h.calls())), guardians, "and it is the child's own");
		} finally {
			h.hosts.open(first);
		}
		await bounded(starting);
	});
}
