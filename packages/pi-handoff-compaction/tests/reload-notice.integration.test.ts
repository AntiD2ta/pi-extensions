import assert from "node:assert/strict";
import test from "node:test";

import { fauxSession, untilPiLogsRejection } from "./faux-session.ts";

const reloadFailure = "Handoff compaction failed before context replacement: the session was reloaded. The conversation was not compacted.";

// Pi's interactive reload clears the chat and draws it again before it starts the extensions. `notifications` is what the chat shows.
const rebuildChat = (notifications: string[]) => () => { notifications.length = 0; };

// Pi 1.5.1 and later refuse to reload during a response. A handoff whose prompt Pi rejected is still in progress with nothing running, so a reload ends it.
test("a reload that ends a handoff shows the failure after Pi has rebuilt the chat", async (t) => {
	const { session, notifications, coordination, setCredentials } = await fauxSession(t, { tools: ["write"], agentReplies: [] });
	await setCredentials(false);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	await untilPiLogsRejection(notifications);

	await session.reload({ beforeSessionStart: rebuildChat(notifications) });

	assert.deepEqual(notifications, [reloadFailure]);
	assert.deepEqual(coordination, ["hold", "failure"]);
});

test("a reload with no handoff in progress shows nothing after Pi has rebuilt the chat", async (t) => {
	const { session, notifications } = await fauxSession(t, { tools: ["write"], agentReplies: [] });

	await session.reload({ beforeSessionStart: rebuildChat(notifications) });

	assert.deepEqual(notifications, []);
});

test("the failure a reload ended is not shown again by the next reload", async (t) => {
	const { session, notifications, setCredentials } = await fauxSession(t, { tools: ["write"], agentReplies: [] });
	await setCredentials(false);
	await assert.rejects(session.compact(), /Compaction cancelled/);
	await untilPiLogsRejection(notifications);
	await session.reload({ beforeSessionStart: rebuildChat(notifications) });
	assert.deepEqual(notifications, [reloadFailure]);

	await session.reload({ beforeSessionStart: rebuildChat(notifications) });

	assert.deepEqual(notifications, []);
});
