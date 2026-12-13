import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";

import {
	compactionEntries,
	fauxSession,
	handoffPathInPrompt,
	reserveTokens,
	thresholdCrossingWrite,
	writeHandoff,
} from "./faux-session.ts";

// Pi starts a prompt in the background and only logs a rejection, which it does for a model without credentials.
// The handoff is told nothing, so a prompt whose run has not started after this wait counts as rejected.
const promptWindow = 60_000;

// Pi's log of the rejection is the only sign of it. Waiting on event loop turns and the real clock cannot be skipped by the fake one.
async function untilPiLogsRejection(notifications: string[]) {
	const start = Date.now();
	while (notifications.length === 0 && Date.now() - start < 2_000) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(notifications.length, 1, "Pi logged the rejection");
	assert.match(notifications[0] ?? "", /"event":"send_user_message".*No API key found/);
}

test("a handoff prompt that Pi rejects fails the handoff and opens the input gate", async (t) => {
	const { session, notifications, coordination, requests, setCredentials, handoffEnded, unusedReplies } = await fauxSession(t, {
		tools: ["write"],
		agentReplies: [fauxAssistantMessage("Next task done.")],
	});
	await setCredentials(false);
	t.mock.timers.enable({ apis: ["setTimeout"] });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await untilPiLogsRejection(notifications);
	assert.deepEqual(coordination, ["hold"], "Pi told the handoff nothing");

	t.mock.timers.tick(promptWindow);
	t.mock.timers.reset();

	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.equal(await handoffEnded(), "failure");
	assert.equal(
		notifications[1],
		"Handoff compaction failed before context replacement: the handoff turn could not be started. The conversation was not compacted.",
	);

	await setCredentials(true);
	await session.prompt("Next task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Next task"]);
	assert.equal(notifications.length, 2, "the input gate let the prompt through");
	assert.equal(unusedReplies(), 0);
});

test("a rejected handoff prompt after an automatic trigger leaves later compaction to Pi", async (t) => {
	let loseCredentials = async () => {};
	const { manager, session, notifications, coordination, requests, setCredentials, handoffEnded, unusedReplies } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			async () => { await loseCredentials(); return thresholdCrossingWrite(); },
			fauxAssistantMessage("Second task done."),
		],
	});
	loseCredentials = () => setCredentials(false);
	t.mock.timers.enable({ apis: ["setTimeout"] });

	await session.prompt("Original task");
	await untilPiLogsRejection(notifications);
	t.mock.timers.tick(promptWindow);
	t.mock.timers.reset();

	assert.equal(await handoffEnded(), "failure");
	assert.equal(
		notifications[1],
		"Handoff compaction failed before context replacement: the handoff turn could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	);
	await setCredentials(true);
	await session.prompt("Second task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "Second task"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "failure"]);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction && !compaction.fromHook, "Pi summarized, the handoff did not replace the context");
	assert.match(JSON.stringify(manager.buildSessionContext()), /Second task done\./);
});

test("a continuation prompt that Pi rejects is reported as a stopped continuation", async (t) => {
	let handoffPath: string | undefined;
	let loseCredentials = async () => {};
	const { manager, session, notifications, coordination, setCredentials, handoffEnded, unusedReplies } = await fauxSession(t, {
		tools: ["write"],
		agentReplies: [
			(context, options, state, model) => {
				handoffPath = handoffPathInPrompt(context.messages.at(-1)?.content);
				return writeHandoff(context, options, state, model);
			},
			async () => { await loseCredentials(); return fauxAssistantMessage("Handoff complete."); },
		],
	});
	loseCredentials = () => setCredentials(false);
	t.mock.timers.enable({ apis: ["setTimeout"] });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await untilPiLogsRejection(notifications);
	assert.deepEqual(coordination, ["hold"], "Pi told the handoff nothing");
	assert.ok(compactionEntries(manager).some((entry) => entry.fromHook), "the handoff replaced the context");

	t.mock.timers.tick(promptWindow);
	t.mock.timers.reset();

	assert.equal(await handoffEnded(), "failure");
	assert.equal(
		notifications[1],
		`Handoff compaction succeeded, but the continuation stopped: the continuation prompt could not be started. To resume, ask the agent to read and follow ${handoffPath}.`,
	);
	assert.equal(unusedReplies(), 0);
});
