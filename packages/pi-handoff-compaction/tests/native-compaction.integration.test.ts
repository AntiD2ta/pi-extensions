import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import {
	assertCompactedByPi,
	compactionEntries,
	fauxSession,
	readLargeFile,
	reserveTokens,
	thresholdCrossingWrite,
	writeHandoff,
	writeLargeFile,
} from "./faux-session.ts";

// A print or JSON run ends when its prompt returns, and an RPC client stops waiting at the first `agent_settled`.
// A handoff that interrupts one would end the task, so Pi compacts as it would without the extension.
for (const mode of ["rpc", "json", "print"] as const) {
	test(`a ${mode} session that crosses Pi's threshold compacts with Pi's built-in compaction and the run continues`, async (t) => {
		const { manager, session, requests, reasons, coordination, notifications, unusedReplies } = await fauxSession(t, {
			tools: ["write"],
			reserveTokens,
			mode,
			agentReplies: [thresholdCrossingWrite, fauxAssistantMessage("Task done.")],
		});

		await session.prompt("Original task");
		await session.waitForIdle();

		assert.deepEqual(requests, ["Original task", "tool result"]);
		assert.equal(unusedReplies(), 0);
		assert.deepEqual(reasons, ["threshold"]);
		assertCompactedByPi(manager, notifications);
		assert.deepEqual(coordination, []);
		assert.match(JSON.stringify(manager.buildSessionContext()), /Task done\./);
	});

	test(`a ${mode} session that overflows compacts with Pi's built-in compaction and retries`, async (t) => {
		const { manager, session, requests, reasons, coordination, notifications, unusedReplies } = await fauxSession(t, {
			tools: ["write"],
			reserveTokens: 1_000,
			mode,
			agentReplies: [
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" }),
				fauxAssistantMessage("Task resumed."),
			],
		});

		await session.prompt("Original task");
		await session.waitForIdle();

		assert.deepEqual(reasons, ["overflow"]);
		assert.ok(!requests.includes("handoff prompt"), "no handoff prompt");
		assertCompactedByPi(manager, notifications);
		assert.deepEqual(coordination, []);
		assert.equal(unusedReplies(), 0);
		const context = JSON.stringify(manager.buildSessionContext());
		assert.match(context, /Task resumed\./);
		assert.doesNotMatch(context, /context length exceeded/);
	});

	// Pi's threshold (7,000 tokens) and the extension's own trigger (9,000 tokens) are crossed on the same turn.
	test(`a ${mode} session that crosses both thresholds compacts once with Pi's built-in compaction and the run continues`, async (t) => {
		const { root, manager, session, requests, reasons, coordination, notifications, turnEndTokens, unusedReplies } = await fauxSession(t, {
			tools: ["read", "write"],
			reserveTokens,
			mode,
			agentReplies: [
				readLargeFile,
				fauxAssistantMessage("Task done."),
			],
		});
		writeLargeFile(root);

		await session.prompt("Original task");
		await session.waitForIdle();

		assert.ok((turnEndTokens[0] ?? 0) >= 9_000, `the extension's own trigger must be crossed, saw ${turnEndTokens[0]}`);
		assert.deepEqual(requests, ["Original task", "tool result"]);
		assert.equal(unusedReplies(), 0, "the run must continue after compaction");
		assert.deepEqual(reasons, ["threshold"]);
		assertCompactedByPi(manager, notifications);
		assert.deepEqual(coordination, []);
		assert.match(JSON.stringify(manager.buildSessionContext()), /Task done\./);
	});

	// Pi's own compaction is off, so only the extension's trigger at 9,000 tokens is crossed.
	test(`a ${mode} session that reaches the extension's own automatic threshold is not interrupted`, async (t) => {
		const { root, manager, session, requests, reasons, coordination, notifications, turnEndTokens, unusedReplies } = await fauxSession(t, {
			tools: ["read", "write"],
			mode,
			agentReplies: [
				readLargeFile,
				fauxAssistantMessage("Task done."),
			],
		});
		writeLargeFile(root);

		await session.prompt("Original task");
		await session.waitForIdle();

		assert.ok((turnEndTokens[0] ?? 0) >= 9_000, `the extension's own trigger must be crossed, saw ${turnEndTokens[0]}`);
		assert.deepEqual(requests, ["Original task", "tool result"]);
		assert.equal(unusedReplies(), 0, "the run must finish");
		assert.deepEqual(reasons, []);
		assert.deepEqual(compactionEntries(manager), []);
		assert.deepEqual(coordination, []);
		assert.deepEqual(notifications, []);
	});

	test(`a manual compaction in a ${mode} session uses Pi's built-in compaction`, async (t) => {
		const { manager, session, notifications, reasons, coordination } = await fauxSession(t, { tools: ["write"], mode, agentReplies: [] });
		manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

		const result = await session.compact();

		assert.deepEqual(reasons, ["manual"]);
		assert.match(result.summary, /Built-in summary\./);
		assertCompactedByPi(manager, notifications);
		assert.deepEqual(coordination, []);
	});
}

const failedHandoffNotice = "Handoff compaction failed before context replacement: the handoff file was not written successfully. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.";

// The first run is cut at Pi's threshold and its handoff turn writes no document, so its context stays above the threshold.
test("a run after a failed automatic handoff is not cut at its first threshold check", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
			fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "notes" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Second task done."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();
	await session.prompt("Second task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "Second task", "tool result"]);
	assert.equal(unusedReplies(), 0);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction && !compaction.fromHook, "Pi summarized, the handoff did not replace the context");
	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.deepEqual(notifications, [failedHandoffNotice]);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Second task done\./);
});

test("after a failed automatic handoff Pi's built-in compaction handles a threshold crossed mid-run", async (t) => {
	const { manager, session, requests, coordination, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
			thresholdCrossingWrite,
			fauxAssistantMessage("Second task done."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();
	await session.prompt("Second task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "Second task", "tool result"]);
	assert.equal(unusedReplies(), 0);
	const compactions = compactionEntries(manager);
	assert.equal(compactions.length, 2, "Pi compacted before the run and again mid-run");
	assert.ok(compactions.every((entry) => !entry.fromHook), "Pi summarized, the handoff did not replace the context");
	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Second task done\./);
});

// The later task's first tool batch takes the context past the extension's 90 percent trigger, before any turn can report lower usage.
test("a manual handoff that succeeds after a failed automatic one re-enables automatic handoffs", async (t) => {
	const { root, session, requests, coordination, handoffEnded } = await fauxSession(t, {
		tools: ["read", "write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
			readLargeFile,
			fauxAssistantMessage("Done."),
		],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();

	await assert.rejects(session.compact(), /Compaction cancelled/);
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	await session.prompt("Later task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();

	assert.deepEqual(requests, [
		"Original task",
		"handoff prompt",
		"handoff prompt",
		"tool result",
		"continuation prompt",
		"Later task",
		"handoff prompt",
	]);
	assert.deepEqual(coordination, ["hold", "failure", "hold", "release", "hold", "failure"]);
});

// Pi's overflow recovery ignores an error that is not newer than the latest compaction. A scripted message is stamped when the test is set up, so it gets a later timestamp.
test("an overflow after a failed automatic handoff is compacted by Pi, and the run retries", async (t) => {
	const { manager, session, requests, reasons, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded", timestamp: Date.now() + 60_000 }),
			fauxAssistantMessage("Second task done."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();
	await session.prompt("Second task");
	await session.waitForIdle();

	assert.equal(unusedReplies(), 0);
	assert.deepEqual(requests.slice(0, 3), ["Original task", "handoff prompt", "Second task"]);
	assert.ok(reasons.includes("overflow"), `Pi recovered from the overflow: ${reasons}`);
	assert.ok(compactionEntries(manager).every((entry) => !entry.fromHook), "Pi summarized, the handoff did not replace the context");
	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.deepEqual(notifications, [failedHandoffNotice]);
	const context = JSON.stringify(manager.buildSessionContext());
	assert.match(context, /Second task done\./);
	assert.doesNotMatch(context, /context length exceeded/);
});

// Pi's compaction is off, so the extension's own trigger at 9,000 tokens starts the handoff and nothing takes over from it afterwards.
test("a failed automatic handoff leaves the run after it alone when Pi's compaction is off", async (t) => {
	const { root, session, requests, reasons, coordination, notifications, turnEndTokens, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["read", "write"],
		agentReplies: [
			readLargeFile,
			fauxAssistantMessage("Done."),
			fauxAssistantMessage("Second task done."),
		],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();
	await session.prompt("Second task");
	await session.waitForIdle();

	assert.ok((turnEndTokens.at(-1) ?? 0) >= 9_000, "the context is still over the extension's trigger");
	assert.deepEqual(requests, ["Original task", "handoff prompt", "Second task"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(reasons, ["manual"], "nothing compacted after the failed handoff");
	assert.deepEqual(coordination, ["hold", "failure"]);
	// Pi's compaction is off, so the notice must not promise that Pi compacts.
	assert.deepEqual(notifications, [failedHandoffNotice]);
});

test("a reload starts with automatic handoffs on, like a new session", async (t) => {
	const { session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();
	await session.reload();
	await session.prompt("Second task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "handoff prompt", "tool result", "continuation prompt"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "failure", "hold", "release"]);
	assert.deepEqual(notifications, [failedHandoffNotice]);
});
