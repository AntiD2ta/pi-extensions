import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, guardFile, processStart, writeGuard } from "../guardian.ts";
import { childOf, converse, harness, newSession, startParams, untilUnguarded } from "./harness.ts";
import { bounded, fakeParent, goneParent } from "./support.ts";

/** What a guardian leaves when it gave up: the guard file stays, with a note of what the host last said. */
const stranded = (hostName: string, extra: Partial<Guard> = {}): Guard => ({
	host: "app",
	name: "ghost",
	hostName,
	address: "t-ghost",
	owner: { pid: 2 ** 22 },
	guardian: { id: "gone" },
	gaveUp: { at: Date.parse("2026-01-02T03:04:05Z"), warnings: ["hc rm failed: the terminal is still running"] },
	...extra,
});

const reported = (messages: Array<{ message: { content: string } }>) => messages.flatMap(({ message }) => message.content.match(/^stranded: .*/gm) ?? []);

test("a child whose guardian gave up is reported at the next session start, with where it is, what the host said and how to remove it, and only once", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.start("startup");

	assert.equal(h.sent.length, 1);
	const { message, options } = h.sent[0];
	assert.equal(message.customType, "subagent-result");
	assert.equal(message.display, true);
	assert.equal(options, undefined, "it answers nothing the parent waits for, so it does not wake it");
	assert.match(message.content, /^Subagent report \(automatic, not from the user\)/);
	assert.match(message.content, /stranded: ghost \(host name ghost-aaaaaa\) is still on App terminal t-ghost/);
	assert.match(message.content, /Its guardian gave up on 2026-01-02T03:04:05\.000Z/);
	assert.match(message.content, /hc rm failed: the terminal is still running/);
	assert.match(message.content, /Remove it by hand: hc kill t-ghost, then hc rm t-ghost\./);

	await h.shutdown("reload");
	const next = h.load();
	await next.start("reload");
	assert.equal(next.sent.length, 0, "the transcript holds the report, so the next start does not make it again");
});

test("a TUI child is reported with its tab, or with its label when the tab was never known, and with the commands the cleanup runs", async (t) => {
	const h = harness(t, "tui");
	writeGuard(guardFile("fix-bbbbbb"), stranded("fix-bbbbbb", { host: "tui", name: "fix", address: undefined, tabId: "w1:t-fix", paneId: "w1:p-fix" }));
	// The tab of the second was made in another workspace than the one this Pi runs in.
	writeGuard(guardFile("lost-cccccc"), stranded("lost-cccccc", { host: "tui", name: "lost", address: undefined, workspaceId: "w2" }));

	await h.start("startup");

	assert.equal(h.sent.length, 1, "both are in one message");
	const { content } = h.sent[0].message;
	assert.match(content, /stranded: fix \(host name fix-bbbbbb\) is still on Herdr tab w1:t-fix\./);
	assert.match(content, /Remove it by hand: herdr agent send-keys fix-bbbbbb ctrl\+d, then herdr tab close w1:t-fix\./);
	assert.match(content, /stranded: lost \(host name lost-cccccc\) is still on a Herdr tab labelled lost-cccccc\./);
	assert.match(content, /Remove it by hand: herdr agent send-keys lost-cccccc ctrl\+d, then herdr tab list --workspace w2, then herdr tab close <tab id> for the tab labelled lost-cccccc\./);
});

test("a quit reports nothing, because the session is ending and what it sent would be neither seen nor kept: the next session start still has it to report", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.shutdown("quit");
	assert.equal(h.sent.length, 0);

	const next = h.load();
	await next.start("startup");
	assert.equal(reported(next.sent).length, 1);
});

test("a reload or a switch reports nothing: only a session start does", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));

	await h.shutdown("reload");
	await h.shutdown("new");

	assert.equal(h.sent.length, 0);
});

test("every stranded child is reported, in as many messages as it takes", async (t) => {
	const h = harness(t, "app");
	for (let index = 0; index < 8; index++) writeGuard(guardFile(`ghost${index}-aaaaaa`), stranded(`ghost${index}-aaaaaa`, { name: `ghost${index}` }));

	await h.start("startup");

	assert.deepEqual(h.sent.map((sent) => reported([sent]).length), [6, 2]);
	assert.deepEqual(reported(h.sent).map((line) => line.split(" ")[1]).sort(), Array.from({ length: 8 }, (_, index) => `ghost${index}`));
	assert.doesNotMatch(h.sent.map((sent) => sent.message.content).join("\n"), /next session start/, "none is left for later");
});

test("a guard is kept until the parent's transcript holds its report: one that never landed is made again at the next start", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	// Pi has the message in its queue, and has not written it to the transcript.
	h.hold = true;
	await h.start("startup");
	assert.equal(h.sent.length, 1);
	await h.shutdown("reload");

	const next = h.load();
	await next.start("reload");
	assert.equal(next.sent.length, 1, "the first never landed, so it is told again");

	// The session now holds a conversation, and Pi has written the report with it: the guard goes.
	converse(h.session);
	await next.endRun();
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(other.sent.length, 0, "the parent has been told, so nothing is left to tell another session");
});

test("a report that Pi holds in memory and never wrote to the session file lets no guard go: another session tells it again", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	// The conversation is on disk, and then writes fail, as on a full disk: Pi appends the report to its memory, and the file never has it.
	converse(h.session);
	h.session.failWrites = true;
	await h.start("startup");
	assert.equal(h.sent.length, 1);
	await h.endRun();

	const other = h.load({ session: newSession("session-2") });
	await other.start("new");

	assert.equal(reported(other.sent).length, 1, "the file never held the report, so it is told again");
});

test("a session without a conversation writes no transcript, so its report is no reason to let the guard go: another session tells it again", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	await h.start("startup");
	assert.equal(h.sent.length, 1);
	await h.shutdown("reload");
	const reloaded = h.load();
	await reloaded.start("reload");
	assert.equal(reloaded.sent.length, 0, "the same session holds its report, written or not");

	const other = h.load({ session: newSession("session-2") });
	await other.start("new");

	assert.equal(reported(other.sent).length, 1, "nothing of the first session was kept");
});

test("a session that is not kept has no transcript to write at all: however long it talks, its report lets no guard go", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	const session = { ...newSession("in-memory"), file: undefined };
	const memory = h.load({ session });
	await memory.start("startup");
	assert.equal(memory.sent.length, 1);

	converse(session);
	await memory.endRun();

	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(reported(other.sent).length, 1, "nothing of the first was written, so the next tells it again");
});

test("a report that landed after the start, while the parent was in a run, lets the guard go once the run settles", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	converse(h.session);
	h.hold = true;
	await h.start("startup");
	assert.equal(h.sent.length, 1);

	h.land();
	await h.endRun();

	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(other.sent.length, 0);
});

test("a child of this session whose guardian gave up is reported and not taken: nothing guards it again, and its guard goes once the parent has been told", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	// While Pi was away, its owner died and the guardian of the child gave up.
	writeGuard(guardFile(child.hostName), stranded(child.hostName, { name: "review", address: "t-review" }));
	await untilUnguarded(h, child.hostName);

	const next = h.load();
	await next.start("reload");

	assert.equal(next.sent.length, 1, "the parent is told that its guardian gave up");
	assert.match(next.sent[0].message.content, new RegExp(`stranded: review \\(host name ${child.hostName}\\)`));
	assert.deepEqual(h.guardians(child.hostName), [], "and this Pi took nothing over");

	// Once the parent has been told, the guard goes: another session has nothing to tell.
	converse(h.session);
	await next.endRun();
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(other.sent.length, 0);
});

test("a child whose owner and guardian are both gone is reported too, though its guardian never gave up", async (t) => {
	const h = harness(t, "app");
	const dead = await goneParent(t);
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa", { owner: { pid: dead.pid }, guardian: { id: "gone", pid: dead.pid }, gaveUp: undefined }));

	await h.start("startup");

	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].message.content, /stranded: ghost \(host name ghost-aaaaaa\) is still on App terminal t-ghost\. Its owner and its guardian are gone, and the host has not confirmed the removal\. Remove it by hand: hc kill t-ghost, then hc rm t-ghost\./);
	assert.doesNotMatch(h.sent[0].message.content, /gave up/);
});

test("a child that a guardian is still removing, or whose owner lives, is not stranded: nothing is reported", async (t) => {
	const h = harness(t, "app");
	const live = fakeParent(t);
	const dead = await goneParent(t);
	writeGuard(guardFile("cleaning-aaaaaa"), stranded("cleaning-aaaaaa", { name: "cleaning", owner: { pid: dead.pid }, guardian: { id: "other", pid: live.pid, start: processStart(live.pid) }, gaveUp: undefined }));
	writeGuard(guardFile("owned-bbbbbb"), stranded("owned-bbbbbb", { name: "owned", owner: { pid: live.pid, start: processStart(live.pid) }, guardian: { id: "other", pid: dead.pid }, gaveUp: undefined }));

	await h.start("startup");

	assert.deepEqual(h.sent, []);
});

test("a report whose line in the session file is not whole lets no guard go: another session tells it again", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa"));
	h.hold = true;
	await h.start("startup");
	converse(h.session);
	h.land();
	// Pi's write stopped short of the end of the report's line, which is the last one in the file.
	const file = h.session.file ?? "";
	writeFileSync(file, readFileSync(file, "utf8").slice(0, -1));

	await h.endRun();

	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(reported(other.sent).length, 1, "the file never held the whole report, so it is told again");
});

test("a guardian that gives up after its limit leaves what the next session start reports", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc rm", { code: 1, stderr: "the terminal is still running" });
	const file = guardFile("ghost-aaaaaa");
	writeGuard(file, stranded("ghost-aaaaaa", { guardian: { id: "guardian-1" }, gaveUp: undefined }));
	const script = fileURLToPath(new URL("../guardian.ts", import.meta.url));
	const guardian = spawn(process.execPath, ["--experimental-strip-types", script, file, "20", "guardian-1", "300"], { stdio: "ignore" });
	t.after(() => {
		guardian.kill("SIGKILL");
	});
	await bounded(new Promise((resolve) => guardian.once("exit", resolve)));

	await h.start("startup");

	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].message.content, /stranded: ghost \(host name ghost-aaaaaa\) is still on App terminal t-ghost/);
	assert.match(h.sent[0].message.content, /hc rm failed: the terminal is still running/);
});

for (const [why, guardian] of [
	["its pid was never recorded", () => ({ id: "gone" })],
	["a process holds its pid, and no start time was kept to tell them apart", (t: TestContext) => ({ id: "gone", pid: fakeParent(t).pid })],
] as const) {
	test(`a guard whose guardian cannot be told from another process is no stranded child: ${why}`, async (t) => {
		const h = harness(t, "app");
		writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa", { gaveUp: undefined, guardian: guardian(t) }));

		await h.start("startup");

		assert.equal(h.sent.length, 0);
	});
}
