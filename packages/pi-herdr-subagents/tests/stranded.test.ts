import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { type Guard, guardFile, writeGuard } from "../guardian.ts";
import { childOf, converse, harness, newSession, startParams, untilGuarded } from "./harness.ts";
import { anotherPi, bounded, guardianPids } from "./support.ts";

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

test("a child that this session adopts is guarded again, and its report still comes: its note stays until the parent has been told", async (t) => {
	const h = harness(t, "app");
	await h.start();
	const child = childOf(await h.call(startParams));
	await h.shutdown("reload");
	// While Pi was away, the guardian of the child gave up.
	writeGuard(guardFile(child.hostName), stranded(child.hostName, { name: "review", address: "t-review" }));

	const next = h.load();
	await next.start("reload");

	assert.equal(next.sent.length, 1, "the host still has it, and the parent is told that its guardian gave up");
	assert.match(next.sent[0].message.content, new RegExp(`stranded: review \\(host name ${child.hostName}\\)`));
	await untilGuarded(h, child.hostName);

	// Once the parent has been told, the child is its session's again: the note goes, and the guardian stays.
	converse(h.session);
	await next.endRun();
	const other = h.load({ session: newSession("session-2") });
	await other.start("new");
	assert.equal(other.sent.length, 0);
	assert.equal(h.guardians(child.hostName).length, 1, "and the child is still guarded");
});

test("a child that another Pi adopted since is that Pi's: it is neither reported nor let go by this one", async (t) => {
	const h = harness(t, "app");
	const hostName = "ghost-aaaaaa";
	writeGuard(guardFile(hostName), stranded(hostName, { name: "review", address: "t-review" }));
	// Another Pi, as a process of its own, takes the child over and guards it again.
	await anotherPi(t, { host: "app", name: "review", hostName, address: "t-review" }, 60_000);

	await h.start("startup");

	assert.deepEqual(h.sent, []);
	assert.equal(guardianPids(guardFile(hostName)).length, 1, "its guardian is still there");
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

test("a guard that has not given up is no stranded child", async (t) => {
	const h = harness(t, "app");
	writeGuard(guardFile("ghost-aaaaaa"), stranded("ghost-aaaaaa", { gaveUp: undefined }));

	await h.start("startup");

	assert.equal(h.sent.length, 0);
});
