import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, type FauxResponseStep } from "@earendil-works/pi-ai";

import { assertCompactedByPi, compactionEntries, fauxSession, readLargeFile, writeLargeFile } from "./faux-session.ts";

// A session whose only active tool is `read`, like a subagent launched with `--tools read,grep,find,ls`.
function readOnlySession(t: TestContext, options: { agentReplies: FauxResponseStep[]; reserveTokens?: number }) {
	return fauxSession(t, { ...options, tools: ["read"] });
}

test("manual compaction in a read-only session uses Pi's built-in compaction", async (t) => {
	const { manager, session, notifications, reasons } = await readOnlySession(t, { agentReplies: [] });
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

	const result = await session.compact();

	assert.deepEqual(reasons, ["manual"]);
	assert.match(result.summary, /Built-in summary\./);
	assertCompactedByPi(manager, notifications);
});

test("provider overflow in a read-only session compacts with Pi's built-in compaction and retries", async (t) => {
	const { manager, session, notifications, reasons, unusedReplies } = await readOnlySession(t, {
		agentReplies: [
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" }),
			fauxAssistantMessage("Task resumed."),
		],
		reserveTokens: 1_000,
	});

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.deepEqual(reasons, ["overflow"]);
	assertCompactedByPi(manager, notifications);
	assert.equal(unusedReplies(), 0);
	const context = JSON.stringify(manager.buildSessionContext());
	assert.match(context, /Task resumed\./);
	assert.doesNotMatch(context, /context length exceeded/);
});

// Pi's threshold (7,000 tokens) and the extension's own trigger (9,000 tokens) both fire on the same turn.
// The extension must not add a second compaction that aborts the run, because nothing resumes it.
test("a native threshold in a read-only session compacts once with Pi's built-in compaction and the run continues", async (t) => {
	const { root, manager, session, notifications, reasons, turnEndTokens, unusedReplies } = await readOnlySession(t, {
		agentReplies: [
			readLargeFile,
			fauxAssistantMessage("Task resumed."),
		],
		reserveTokens: 3_000,
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.ok((turnEndTokens[0] ?? 0) >= 9_000, `the extension's own trigger must be crossed, saw ${turnEndTokens[0]}`);
	assert.equal(unusedReplies(), 0, "the run must continue after compaction");
	assert.deepEqual(reasons, ["threshold"]);
	assertCompactedByPi(manager, notifications);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
});

// Pi's own compaction is off, so only the extension's trigger is crossed.
test("a read-only run is not aborted at the extension's own automatic threshold", async (t) => {
	const { root, manager, session, notifications, reasons, turnEndTokens, unusedReplies } = await readOnlySession(t, {
		agentReplies: [
			readLargeFile,
			fauxAssistantMessage("Task done."),
		],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.ok((turnEndTokens[0] ?? 0) >= 9_000, `the extension's own trigger must be crossed, saw ${turnEndTokens[0]}`);
	assert.equal(unusedReplies(), 0, "the run must finish");
	assert.deepEqual(reasons, []);
	assert.deepEqual(compactionEntries(manager), []);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task done\./);
});
