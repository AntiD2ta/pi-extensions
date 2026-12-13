import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import handoffCompaction from "../index.ts";
import { handoffDocument, handoffPathInPrompt } from "./faux-session.ts";

const liveSignal = () => new AbortController().signal;
const abortedSignal = () => AbortSignal.abort();

// A loaded extension in a session the test drives event by event.
function loadedSession(options: { signal?: AbortSignal; idle?: boolean; mode?: ExtensionContext["mode"]; sessionId?: string } = {}) {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const state = {
		signal: options.signal,
		idle: options.idle ?? false,
		pending: false,
		tokens: 0,
		messages: [] as string[],
		compactions: [] as Array<{ onComplete?: () => void; onError?: (error: Error) => void }>,
		compactThrows: false,
		sendThrows: false,
		tools: ["write"],
		notifications: [] as string[],
		coordination: [] as string[],
	};
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => state.tools,
		sendUserMessage(message: string) {
			if (state.sendThrows) throw new Error("stale context");
			state.messages.push(message);
		},
		appendEntry() {},
		events: {
			emit(_channel: string, data: { kind: string }) { state.coordination.push(data.kind); },
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		mode: options.mode,
		get signal() { return state.signal; },
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		hasUI: true,
		ui: { notify(message: string) { state.notifications.push(message); } },
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: state.tokens, contextWindow: 200_000, percent: state.tokens / 2_000 }),
		compact(options: { onComplete?: () => void; onError?: (error: Error) => void }) {
			if (state.compactThrows) throw new Error("stale context");
			state.compactions.push(options);
		},
		sessionManager: { getLeafId: () => "handoff-boundary", getSessionId: () => options.sessionId ?? "session-1" },
	};

	handoffCompaction(pi);
	const hook = (name: string) => {
		const handler = handlers.get(name);
		assert.ok(handler, name);
		return async (event: object) => handler(event as never, ctx as never);
	};
	return {
		state,
		start: async (event: object) => {
			const handler = handlers.get("session_start");
			assert.ok(handler, "session_start");
			return handler(event as never, ctx as never);
		},
		beforeCompact: hook("session_before_compact"),
		compactFailed: hook("session_compact_failed"),
		agentStart: hook("agent_start"),
		beforeAgentStart: hook("before_agent_start"),
		turnEnd: hook("turn_end"),
		toolResult: hook("tool_result"),
		agentEnd: hook("agent_end"),
		settled: hook("agent_settled"),
		input: hook("input"),
		shutdown: hook("session_shutdown"),
	};
}

// The agent writes the latest handoff document and its turn settles.
async function settleHandoff(t: TestContext, session: ReturnType<typeof loadedSession>, settlement: object = {}) {
	const { state, toolResult, agentEnd, settled } = session;
	const handoffPath = handoffPathInPrompt(state.messages.at(-1));
	assert.ok(handoffPath);
	t.after(() => rmSync(handoffPath, { force: true }));
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false });
	await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
	await settled(settlement);
}

// Pi cancelled its threshold compaction during a run that is live, so the extension aborts it.
async function interruptedSession() {
	const session = loadedSession({ signal: liveSignal() });
	assert.deepEqual(await session.beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	await session.compactFailed({ reason: "threshold", aborted: true });
	assert.equal(session.state.compactions.length, 1, "the run must be aborted before Pi starts its next request");
	return session;
}

test("a threshold cancelled during a live run aborts it and starts the handoff once its manual compaction is cancelled", async () => {
	const { state, beforeCompact, compactFailed, settled } = await interruptedSession();
	assert.deepEqual(state.messages, []);

	// The run that was aborted settles as aborted, which is the extension's own doing.
	state.signal = undefined;
	await settled({ aborted: true });
	assert.deepEqual(state.notifications, []);
	assert.deepEqual(state.messages, []);

	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [] }), { cancel: true });
	state.idle = true;
	await compactFailed({ reason: "manual", aborted: true });

	assert.equal(state.messages.length, 1);
	assert.match(state.messages[0] ?? "", /## Handoff path/);
	assert.equal(state.compactions.length, 1);
	assert.deepEqual(state.coordination, ["hold"]);
	assert.deepEqual(state.notifications, []);
});

test("the error Pi raises for the extension's own cancellation does not fail the handoff", async () => {
	const { state, beforeCompact, compactFailed } = await interruptedSession();
	await beforeCompact({ reason: "manual", branchEntries: [] });
	state.idle = true;
	await compactFailed({ reason: "manual", aborted: true });

	state.compactions[0]?.onError?.(new Error("Compaction cancelled"));

	assert.deepEqual(state.notifications, []);
	assert.deepEqual(state.coordination, ["hold"]);
});

test("a manual compaction that fails before its cancellation fails the handoff once and releases Powerline", async () => {
	const { state, compactFailed, input } = await interruptedSession();

	// Pi reports the failure, then rejects the compaction.
	await compactFailed({ reason: "manual", aborted: false });
	state.compactions[0]?.onError?.(new Error("Nothing to compact (session too small)"));

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the original compaction was not aborted. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("a manual compaction that rejects without a report fails the handoff once and releases Powerline", async () => {
	const { state, input } = await interruptedSession();

	state.compactions[0]?.onError?.(new Error("No model"));
	state.compactions[0]?.onError?.(new Error("No model"));

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the automatic compaction could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("a context that cannot compact fails the handoff and leaves no operation behind", async () => {
	const { state, beforeCompact, compactFailed, input } = loadedSession({ signal: liveSignal() });
	state.compactThrows = true;

	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the automatic compaction could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

for (const [label, aborted, started] of [
	["reports a user abort", true, false],
	["starts the handoff on Pi 1.0, which does not report aborted settlement", undefined, true],
] as const) {
	test(`a run that is already aborted is left alone and ${label}`, async () => {
		const { state, beforeCompact, compactFailed, settled } = loadedSession({ signal: abortedSignal() });

		await beforeCompact({ reason: "threshold", branchEntries: [] });
		await compactFailed({ reason: "threshold", aborted: true });
		assert.equal(state.compactions.length, 0);
		state.signal = undefined;
		await settled(aborted === undefined ? {} : { aborted });

		assert.equal(state.messages.length, started ? 1 : 0);
		assert.deepEqual(state.notifications, started ? [] : [
			"Handoff compaction failed before context replacement: the original run was aborted. The conversation was not compacted.",
		]);
	});
}

test("a threshold cancelled with no run waits for the run that starts and aborts it at its start", async () => {
	const { state, beforeCompact, compactFailed, agentStart, settled } = loadedSession();

	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	assert.equal(state.compactions.length, 0, "no run exists to abort");

	state.signal = liveSignal();
	await agentStart({});
	await agentStart({});
	assert.equal(state.compactions.length, 1);

	state.signal = undefined;
	await settled({ aborted: true });
	assert.deepEqual(state.messages, []);
	assert.deepEqual(state.notifications, []);
});

test("a run that starts is left alone unless a threshold cancellation is waiting for it", async () => {
	for (const reason of ["overflow", "manual"] as const) {
		const { state, beforeCompact, compactFailed, agentStart } = loadedSession({ idle: reason === "manual" });
		await beforeCompact({ reason, branchEntries: [] });
		await compactFailed({ reason, aborted: true });
		state.signal = liveSignal();
		await agentStart({});
		assert.equal(state.compactions.length, 0, reason);
	}
	const none = loadedSession({ signal: liveSignal() });
	await none.agentStart({});
	assert.equal(none.state.compactions.length, 0);

	const aborted = loadedSession();
	await aborted.beforeCompact({ reason: "threshold", branchEntries: [] });
	await aborted.compactFailed({ reason: "threshold", aborted: true });
	aborted.state.signal = abortedSignal();
	await aborted.agentStart({});
	assert.equal(aborted.state.compactions.length, 0);
});

// `before_agent_start` runs between Pi's threshold check and the run's start, and can remove the write tool.
test("a claimed threshold is dropped without aborting the run when the write tool is gone at its start", async () => {
	const { state, beforeCompact, compactFailed, agentStart, input } = loadedSession();

	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	state.tools = ["read"];
	state.signal = liveSignal();
	await agentStart({});

	assert.equal(state.compactions.length, 0, "the run must not be aborted");
	assert.deepEqual(state.coordination, ["hold", "release"]);
	assert.deepEqual(state.notifications, []);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });

	// The attempt is over: a later threshold with `write` back starts a new handoff.
	state.tools = ["write"];
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "release", "hold"]);
});

test("input is rejected from the moment the 90 percent trigger aborts the run", async () => {
	const { state, turnEnd, input } = loadedSession({ signal: liveSignal() });
	state.tokens = 180_000;

	await turnEnd({});
	assert.equal(state.compactions.length, 1);

	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" });
	assert.deepEqual(state.notifications, ["Handoff compaction is in progress. Wait for the continuation prompt to finish."]);
	assert.deepEqual(await input({ source: "extension", text: "Read and follow /tmp/pi-handoff.md" }), { action: "continue" });
});

test("a message queued after the 90 percent trigger leaves its compaction to Pi", async () => {
	const { state, turnEnd, beforeCompact, input } = loadedSession({ signal: liveSignal() });
	state.tokens = 180_000;
	await turnEnd({});
	state.pending = true;

	assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] }), undefined);
	assert.deepEqual(state.coordination, []);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });

	// The trigger is spent, so it can start again once the queue is empty.
	state.pending = false;
	await turnEnd({});
	assert.equal(state.compactions.length, 2);
});

test("queued input makes Pi compact its own threshold instead of the extension claiming it", async () => {
	const { state, beforeCompact, input } = loadedSession({ signal: liveSignal() });
	state.pending = true;

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
	assert.deepEqual(state.coordination, []);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });

	state.pending = false;
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold"]);
});

test("queued input holds back the extension's own trigger until the queue is empty", async () => {
	const { state, turnEnd } = loadedSession({ signal: liveSignal() });
	state.tokens = 180_000;
	state.pending = true;

	await turnEnd({});
	assert.equal(state.compactions.length, 0);

	state.pending = false;
	await turnEnd({});
	await turnEnd({});
	assert.equal(state.compactions.length, 1);
});

// Pi 1.1 and later report an abort at settlement even when the last response stopped cleanly. Older Pi omits the flag.
for (const [label, settlement, replaced] of [
	["fails when the user aborted after a clean response", { aborted: true }, false],
	["is verified when the settlement reports no abort", { aborted: false }, true],
	["is verified on Pi 1.0, which does not report aborted settlement", {}, true],
] as const) {
	test(`a handoff turn ${label}`, async (t) => {
		const session = loadedSession({ idle: true });
		const { state, beforeCompact, compactFailed } = session;

		await beforeCompact({ reason: "manual", branchEntries: [] });
		await compactFailed({ reason: "manual", aborted: true });
		await settleHandoff(t, session, settlement);

		assert.equal(state.compactions.length, replaced ? 1 : 0, "the replacement compaction");
		assert.deepEqual(state.notifications, replaced ? [] : [
			"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
		]);
		assert.deepEqual(state.coordination, replaced ? ["hold"] : ["hold", "failure"]);
	});
}

// A print or JSON run ends when its prompt returns, and an RPC client stops waiting at the first `agent_settled`.
// A handoff that interrupts one would end the task, so Pi compacts as it would without the extension.
for (const mode of ["rpc", "json", "print"] as const) {
	test(`a ${mode} session leaves every compaction to Pi`, async () => {
		for (const reason of ["manual", "threshold", "overflow"] as const) {
			const { state, beforeCompact, input } = loadedSession({ signal: liveSignal(), mode });

			assert.equal(await beforeCompact({ reason, branchEntries: [] }), undefined, reason);
			assert.deepEqual(state.coordination, [], reason);
			assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" }, reason);
		}
	});

	test(`a ${mode} session does not start the extension's own trigger at 90 percent`, async () => {
		const { state, turnEnd } = loadedSession({ signal: liveSignal(), mode });
		state.tokens = 180_000;

		await turnEnd({});
		await turnEnd({});

		assert.equal(state.compactions.length, 0);
	});
}

test("a tui session keeps the handoff at every trigger", async () => {
	for (const reason of ["manual", "threshold", "overflow"] as const) {
		const { state, beforeCompact } = loadedSession({ signal: liveSignal(), mode: "tui" });

		assert.deepEqual(await beforeCompact({ reason, branchEntries: [] }), { cancel: true }, reason);
		assert.deepEqual(state.coordination, ["hold"], reason);
	}
	const { state, turnEnd } = loadedSession({ signal: liveSignal(), mode: "tui" });
	state.tokens = 180_000;

	await turnEnd({});

	assert.equal(state.compactions.length, 1);
});

const failedAutomaticNotice = "Handoff compaction failed before context replacement: the handoff file was not written successfully. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.";

// An automatic handoff that claimed Pi's threshold and then failed because the agent wrote no document.
async function sessionAfterFailedAutomaticHandoff() {
	const session = loadedSession({ idle: true });
	await session.beforeCompact({ reason: "threshold", branchEntries: [] });
	await session.compactFailed({ reason: "threshold", aborted: true });
	assert.equal(session.state.messages.length, 1, "the handoff must start");
	await session.settled({});
	assert.deepEqual(session.state.coordination, ["hold", "failure"]);
	return session;
}

// Usage falls below the cutoff, so nothing but a failed handoff holds the extension back.
async function usageFallsAndRises(session: ReturnType<typeof loadedSession>) {
	session.state.tokens = 0;
	await session.turnEnd({});
	session.state.tokens = 180_000;
}

test("after a failed automatic handoff Pi compacts later thresholds and overflows, and the extension's own trigger stays off", async () => {
	const session = await sessionAfterFailedAutomaticHandoff();
	const { state, beforeCompact, turnEnd } = session;
	await usageFallsAndRises(session);

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
	assert.equal(await beforeCompact({ reason: "overflow", branchEntries: [] }), undefined);
	await turnEnd({});
	await turnEnd({});

	assert.equal(state.compactions.length, 0);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

test("a failed automatic handoff says that automatic compaction is left to Pi until a handoff succeeds", async () => {
	const { state } = await sessionAfterFailedAutomaticHandoff();

	assert.deepEqual(state.notifications, [failedAutomaticNotice]);
});

test("a manual compaction still tries a handoff after a failed automatic one", async () => {
	const { state, beforeCompact } = await sessionAfterFailedAutomaticHandoff();

	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "failure", "hold"]);
});

test("a new session starts with automatic handoffs on", async () => {
	await sessionAfterFailedAutomaticHandoff();
	// Pi runs the extension factory again for a new, resumed or forked session and after a reload.
	const { state, beforeCompact } = loadedSession({ signal: liveSignal() });

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold"]);
});

test("a manual handoff that fails does not stop automatic handoffs", async () => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: false });
	await usageFallsAndRises(session);

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the original compaction was not aborted. The conversation was not compacted.",
	]);
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "failure", "hold"]);
});

test("a failed 90 percent trigger stops automatic handoffs", async () => {
	const session = loadedSession({ signal: liveSignal() });
	const { state, turnEnd } = session;
	state.tokens = 180_000;

	await turnEnd({});
	state.compactions[0]?.onError?.(new Error("No model"));
	await usageFallsAndRises(session);
	await turnEnd({});

	assert.equal(state.compactions.length, 1);
	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the automatic compaction could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
});

test("a failed interruption of the run stops automatic handoffs", async () => {
	const session = await interruptedSession();
	const { state, beforeCompact } = session;

	state.compactions[0]?.onError?.(new Error("No model"));
	await usageFallsAndRises(session);

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

test("a shutdown during an automatic handoff does not say that automatic compaction is left to Pi", async () => {
	const { state, shutdown } = await interruptedSession();

	await shutdown({ reason: "new" });

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the session was replaced. The conversation was not compacted.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

// The handoff replaces the context and Pi accepts the continuation prompt. Its run has not started.
async function acceptContinuation(t: TestContext, session: ReturnType<typeof loadedSession>) {
	const { state, beforeAgentStart } = session;
	await settleHandoff(t, session);
	const replacement = state.compactions.at(-1);
	assert.ok(replacement, "the replacement compaction");
	replacement.onComplete?.();
	await beforeAgentStart({ prompt: state.messages.at(-1) });
}

// The continuation run starts, so the session is busy.
async function startContinuation(t: TestContext, session: ReturnType<typeof loadedSession>) {
	await acceptContinuation(t, session);
	session.state.idle = false;
	session.state.signal = liveSignal();
	await session.agentStart({});
}

// The continuation run settles.
async function settleContinuation(session: ReturnType<typeof loadedSession>, stopReason = "stop") {
	await session.agentEnd({ messages: [{ role: "assistant", stopReason }] });
	session.state.idle = true;
	session.state.signal = undefined;
	await session.settled({});
}

// The handoff replaces the context and the continuation run settles.
async function completeHandoff(t: TestContext, session: ReturnType<typeof loadedSession>, continuationStopReason = "stop") {
	await startContinuation(t, session);
	await settleContinuation(session, continuationStopReason);
}

test("a handoff that replaces the context re-enables automatic handoffs", async (t) => {
	const session = await sessionAfterFailedAutomaticHandoff();
	const { state, beforeCompact, compactFailed } = session;

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	await completeHandoff(t, session);
	assert.deepEqual(state.coordination, ["hold", "failure", "hold", "release"]);

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "failure", "hold", "release", "hold"]);
});

// The next run can reach a trigger on its first tool batch, before any turn reports usage below the cutoff.
for (const reason of ["threshold", "overflow"] as const) {
	test(`a successful automatic handoff leaves nothing that cancels the ${reason} compaction right after it`, async (t) => {
		const session = loadedSession({ idle: true });
		const { state, beforeCompact, compactFailed } = session;
		await beforeCompact({ reason: "threshold", branchEntries: [] });
		await compactFailed({ reason: "threshold", aborted: true });
		await completeHandoff(t, session);

		assert.deepEqual(await beforeCompact({ reason, branchEntries: [] }), { cancel: true });
		assert.deepEqual(state.coordination, ["hold", "release", "hold"]);
	});
}

test("a successful automatic handoff leaves nothing that stops the 90 percent trigger right after it", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, turnEnd } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await completeHandoff(t, session);
	const compactions = state.compactions.length;
	state.tokens = 180_000;

	await turnEnd({});

	assert.equal(state.compactions.length, compactions + 1);
});

// Pi's compaction ends a handoff that lost `write`, and the next run can reach a trigger before any turn reports usage below the cutoff.
test("an automatic handoff that ends in Pi's compaction leaves nothing that cancels the threshold compaction right after it", async () => {
	const { state, beforeCompact, compactFailed } = loadedSession({ idle: true });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	state.tools = ["read"];
	await compactFailed({ reason: "threshold", aborted: true });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.compactions.length, 1, "Pi's compaction starts one macrotask later");
	state.compactions[0]?.onComplete?.();
	state.tools = ["write"];

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "release", "hold"]);
});

test("a manual handoff that fails leaves automatic handoffs stopped", async () => {
	const session = await sessionAfterFailedAutomaticHandoff();
	const { state, beforeCompact, compactFailed } = session;

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: false });
	await usageFallsAndRises(session);

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
	assert.deepEqual(state.coordination, ["hold", "failure", "hold", "failure"]);
	assert.equal(
		state.notifications.at(-1),
		"Handoff compaction failed before context replacement: the original compaction was not aborted. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	);
});

// The notice names the handoff document, so the user can resume.
function continuationStoppedNotice(session: ReturnType<typeof loadedSession>, reason: string) {
	return `Handoff compaction succeeded, but the continuation stopped: ${reason}. To resume, ask the agent to read and follow ${handoffPathInPrompt(session.state.messages[0])}.`;
}

test("a failure after the handoff replaced the context says that compaction succeeded and does not stop automatic handoffs", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	await completeHandoff(t, session, "aborted");

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation turn was aborted")]);
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "release", "hold"]);
});

test("a continuation prompt that cannot be sent is reported as a stopped continuation", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	await settleHandoff(t, session);

	state.sendThrows = true;
	state.compactions.at(-1)?.onComplete?.();

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation prompt could not be started")]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

// Pi starts a prompt in the background and only logs a rejection, such as missing credentials, so the extension is told nothing.
// A prompt whose run has not started after this wait counts as rejected.
const promptWindow = 60_000;

test("a handoff prompt that Pi rejects fails the handoff and opens the input gate", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed, input } = loadedSession({ idle: true });
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	assert.equal(state.messages.length, 1, "the handoff prompt was sent");
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" });
	state.notifications.length = 0;

	t.mock.timers.tick(promptWindow - 1);
	assert.deepEqual(state.coordination, ["hold"], "Pi may still start the run");

	t.mock.timers.tick(1);
	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn could not be started. The conversation was not compacted.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("a handoff prompt that Pi rejects counts as a failed automatic handoff when an automatic trigger started it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed } = loadedSession({ idle: true });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	t.mock.timers.tick(promptWindow);

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined, "Pi compacts instead");
});

test("a handoff prompt that Pi rejects after a manual compaction does not stop automatic handoffs", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed } = loadedSession({ idle: true });
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });

	t.mock.timers.tick(promptWindow);

	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "failure", "hold"]);
});

test("a handoff prompt whose run starts is not failed by the wait", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed, agentStart } = loadedSession({ idle: true });
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });

	await agentStart({});
	t.mock.timers.tick(10 * promptWindow);

	assert.deepEqual(state.coordination, ["hold"]);
	assert.deepEqual(state.notifications, []);
});

test("a handoff prompt that cannot be sent fails the handoff at once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed } = loadedSession({ idle: true });
	state.sendThrows = true;
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn could not be started. The conversation was not compacted.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	t.mock.timers.tick(promptWindow);
	assert.equal(state.notifications.length, 1, "reported once");
});

test("a shutdown before the wait ends reports the handoff once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { state, beforeCompact, compactFailed, shutdown } = loadedSession({ idle: true });
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	await shutdown({ reason: "quit" });

	t.mock.timers.tick(promptWindow);

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the session was shut down. The conversation was not compacted.",
	]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

test("a continuation prompt that Pi rejects is reported as a stopped continuation", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, agentStart, input } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await agentStart({});
	await settleHandoff(t, session);
	state.compactions.at(-1)?.onComplete?.();
	assert.equal(state.messages.length, 2, "the continuation prompt was sent");

	t.mock.timers.tick(promptWindow - 1);
	assert.deepEqual(state.coordination, ["hold"], "Pi may still start the run");

	t.mock.timers.tick(1);
	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation prompt could not be started")]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
	// The context was replaced, so the handoff itself worked.
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
});

// The rejected prompt started no run, so a run that another prompt starts meanwhile does not stand in for it.
test("a continuation prompt that Pi rejects while another prompt's run starts is still reported", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, agentStart, beforeAgentStart } = session;
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	await agentStart({});
	await settleHandoff(t, session);
	state.compactions.at(-1)?.onComplete?.();

	await beforeAgentStart({ prompt: "Another prompt" });
	await agentStart({});
	t.mock.timers.tick(promptWindow);

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation prompt could not be started")]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
});

test("a continuation prompt whose run starts is not failed by the wait", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	await startContinuation(t, session);

	t.mock.timers.tick(10 * promptWindow);

	assert.deepEqual(state.coordination, ["hold", "release"]);
	assert.deepEqual(state.notifications, []);
});

test("a shutdown during the continuation says that compaction succeeded", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, shutdown } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await settleHandoff(t, session);
	state.compactions.at(-1)?.onComplete?.();

	await shutdown({ reason: "reload" });

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the session was reloaded")]);
});

// The continuation run is an ordinary run. The operation ends when it starts, and nothing before that point holds input or compaction any less.
test("the handoff holds input, compaction and Powerline until the continuation run starts", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, input } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await acceptContinuation(t, session);

	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" });
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold"]);

	state.signal = liveSignal();
	await session.agentStart({});

	assert.deepEqual(state.coordination, ["hold", "release"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("a run that another prompt starts does not end the handoff", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, beforeAgentStart, agentStart, input } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await settleHandoff(t, session);
	state.compactions.at(-1)?.onComplete?.();

	await beforeAgentStart({ prompt: "Another prompt" });
	await agentStart({});

	assert.deepEqual(state.coordination, ["hold"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" });
});

test("a threshold cancelled during the continuation run aborts it and starts another handoff", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);
	const compactions = state.compactions.length;

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	await compactFailed({ reason: "threshold", aborted: true });

	assert.equal(state.compactions.length, compactions + 1, "the run must be aborted before Pi starts its next request");
	assert.deepEqual(state.coordination, ["hold", "release", "hold"]);
});

test("the 90 percent trigger starts during the continuation run", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, turnEnd } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);
	const compactions = state.compactions.length;
	state.tokens = 180_000;

	await turnEnd({});

	assert.equal(state.compactions.length, compactions + 1);
});

test("queued input makes Pi compact a threshold crossed during the continuation run", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);
	state.pending = true;

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
	assert.deepEqual(state.coordination, ["hold", "release"]);
});

// The notice comes when the run settles, because a later response can still follow a failed one.
for (const [label, stopReason] of [["an abort", "aborted"], ["an error", "error"]] as const) {
	test(`a continuation run that ends in ${label} is reported when it settles, with Powerline already released`, async (t) => {
		const session = loadedSession({ idle: true });
		const { state, beforeCompact, compactFailed, agentEnd, settled } = session;
		await beforeCompact({ reason: "threshold", branchEntries: [] });
		await compactFailed({ reason: "threshold", aborted: true });
		await startContinuation(t, session);

		await agentEnd({ messages: [{ role: "assistant", stopReason }] });
		assert.deepEqual(state.notifications, []);
		await settled({});

		assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation turn was aborted")]);
		assert.deepEqual(state.coordination, ["hold", "release"]);
		await settled({});
		assert.equal(state.notifications.length, 1, "reported once");
	});
}

test("a continuation run that recovers from an error is not reported", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, agentEnd, settled } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);

	await agentEnd({ messages: [{ role: "assistant", stopReason: "error" }] });
	await agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
	await settled({});

	assert.deepEqual(state.notifications, []);
});

test("an abort after the continuation settled is not reported as the continuation stopping", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, agentEnd, settled } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await completeHandoff(t, session);

	// An ordinary run that follows is nothing the handoff watches.
	await agentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] });
	await settled({});

	assert.deepEqual(state.notifications, []);
});

// The handoff that cuts the continuation run takes it over, so the run's abort is the extension's own.
test("a threshold claimed during the continuation run does not report the run it cuts as a stopped continuation", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, agentEnd, settled } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	await agentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] });
	state.idle = true;
	state.signal = undefined;
	await settled({ aborted: true });

	assert.deepEqual(state.notifications, []);
});

test("the 90 percent trigger does not report the continuation run it cuts as a stopped continuation", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, turnEnd, agentEnd, settled } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);
	state.tokens = 180_000;
	await turnEnd({});

	await agentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] });
	state.signal = undefined;
	await settled({ aborted: true });

	assert.deepEqual(state.notifications, []);
});

// Pi settles a run whose start failed after it accepted the prompt, and nothing else would end the operation.
test("a continuation run that settles without starting fails the handoff and opens the input gate", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, settled, input } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await acceptContinuation(t, session);

	await settled({});

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the continuation did not start")]);
	assert.deepEqual(state.coordination, ["hold", "failure"]);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("a shutdown during the continuation run says that compaction succeeded, with Powerline already released", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, shutdown } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, session);

	await shutdown({ reason: "reload" });

	assert.deepEqual(state.notifications, [continuationStoppedNotice(session, "the session was reloaded")]);
	assert.deepEqual(state.coordination, ["hold", "release"]);
});

test("a shutdown after the continuation run settled reports nothing", async (t) => {
	const session = loadedSession({ idle: true });
	const { state, beforeCompact, compactFailed, shutdown } = session;
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	await completeHandoff(t, session);

	await shutdown({ reason: "quit" });

	assert.deepEqual(state.notifications, []);
});

// The user pressed Esc, or Pi aborted the run to replace the session. Neither says anything about whether handoffs work.
for (const [label, stopReason, settlement] of [
	["an abort during an automatic handoff response", "aborted", {}],
	["an abort after a clean automatic handoff response, which Pi 1.1 and later report at settlement", "stop", { aborted: true }],
] as const) {
	test(`${label} does not stop automatic handoffs`, async () => {
		const session = loadedSession({ idle: true });
		const { state, beforeCompact, compactFailed, agentEnd, settled } = session;
		await beforeCompact({ reason: "threshold", branchEntries: [] });
		await compactFailed({ reason: "threshold", aborted: true });

		await agentEnd({ messages: [{ role: "assistant", stopReason }] });
		await settled(settlement);

		assert.deepEqual(state.notifications, [
			"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
		]);
		assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
		assert.deepEqual(state.coordination, ["hold", "failure", "hold"]);
	});
}

// Pi 1.0 reports an abort that lands between two responses, such as during a tool call, as an error. The run's signal still says it was aborted.
test("an abort that Pi reports as an error does not stop automatic handoffs", async () => {
	const { state, beforeCompact, compactFailed, agentEnd, settled } = loadedSession({ idle: true });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	state.signal = abortedSignal();
	await agentEnd({ messages: [{ role: "assistant", stopReason: "error" }] });
	state.signal = undefined;
	await settled({});

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
	]);
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
});

test("an abort of the original run does not stop automatic handoffs", async () => {
	const { state, beforeCompact, compactFailed, settled } = loadedSession({ signal: abortedSignal() });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });
	state.signal = undefined;
	await settled({ aborted: true });

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
	assert.deepEqual(state.coordination, ["hold", "failure", "hold"]);
});

test("a provider error during an automatic handoff turn stops automatic handoffs", async () => {
	const { state, beforeCompact, compactFailed, agentEnd, settled } = loadedSession({ idle: true });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	await agentEnd({ messages: [{ role: "assistant", stopReason: "error" }] });
	await settled({});

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] }), undefined);
});

// Pi aborts the running turn before it shuts the outgoing session down.
test("replacing the session during an automatic handoff turn announces no takeover", async () => {
	const { state, beforeCompact, compactFailed, agentEnd, settled, shutdown } = loadedSession({ idle: true });
	await beforeCompact({ reason: "threshold", branchEntries: [] });
	await compactFailed({ reason: "threshold", aborted: true });

	await agentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] });
	await settled({ aborted: true });
	await shutdown({ reason: "new" });

	assert.deepEqual(state.notifications, [
		"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
	]);
});

test("replacing the session during a manual handoff announces no takeover after an earlier automatic failure", async () => {
	const session = await sessionAfterFailedAutomaticHandoff();
	const { state, beforeCompact, compactFailed, shutdown } = session;
	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });

	await shutdown({ reason: "resume" });

	assert.equal(
		state.notifications.at(-1),
		"Handoff compaction failed before context replacement: the session was resumed. The conversation was not compacted.",
	);
});

// Pi's interactive reload clears the chat and draws it again before the extensions start, so what the outgoing session showed is gone.
// Pi runs the extension factory again after a reload, so these tests load a second extension for the session that follows.
const reloadFailure = "Handoff compaction failed before context replacement: the session was reloaded. The conversation was not compacted.";

test("a reload that ends a handoff shows the failure again when the session starts", async () => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-handoff" });
	await outgoing.beforeCompact({ reason: "manual", branchEntries: [] });
	await outgoing.compactFailed({ reason: "manual", aborted: true });
	await outgoing.shutdown({ reason: "reload" });
	assert.deepEqual(outgoing.state.notifications, [reloadFailure]);

	const incoming = loadedSession({ sessionId: "reload-handoff" });
	await incoming.start({ reason: "reload" });

	assert.deepEqual(incoming.state.notifications, [reloadFailure]);
});

test("a reload that stops the continuation shows the notice that names the handoff document again", async (t) => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-continuation" });
	await outgoing.beforeCompact({ reason: "threshold", branchEntries: [] });
	await outgoing.compactFailed({ reason: "threshold", aborted: true });
	await settleHandoff(t, outgoing);
	outgoing.state.compactions.at(-1)?.onComplete?.();
	await outgoing.shutdown({ reason: "reload" });
	const notice = continuationStoppedNotice(outgoing, "the session was reloaded");
	assert.deepEqual(outgoing.state.notifications, [notice]);

	const incoming = loadedSession({ sessionId: "reload-continuation" });
	await incoming.start({ reason: "reload" });

	assert.deepEqual(incoming.state.notifications, [notice]);
});

test("a reload during the continuation run shows the notice that names the handoff document again", async (t) => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-continuation-run" });
	await outgoing.beforeCompact({ reason: "threshold", branchEntries: [] });
	await outgoing.compactFailed({ reason: "threshold", aborted: true });
	await startContinuation(t, outgoing);
	await outgoing.shutdown({ reason: "reload" });
	const notice = continuationStoppedNotice(outgoing, "the session was reloaded");

	const incoming = loadedSession({ sessionId: "reload-continuation-run" });
	await incoming.start({ reason: "reload" });

	assert.deepEqual(incoming.state.notifications, [notice]);
});

test("a reload shows the failure once, however often the session reloads after it", async () => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-twice" });
	await outgoing.beforeCompact({ reason: "manual", branchEntries: [] });
	await outgoing.compactFailed({ reason: "manual", aborted: true });
	await outgoing.shutdown({ reason: "reload" });
	const first = loadedSession({ sessionId: "reload-twice" });
	await first.start({ reason: "reload" });
	assert.deepEqual(first.state.notifications, [reloadFailure]);

	await first.shutdown({ reason: "reload" });
	const second = loadedSession({ sessionId: "reload-twice" });
	await second.start({ reason: "reload" });

	assert.deepEqual(second.state.notifications, []);
});

test("a reload with no handoff in progress shows nothing when the session starts", async () => {
	const outgoing = loadedSession({ sessionId: "reload-idle" });
	await outgoing.shutdown({ reason: "reload" });

	const incoming = loadedSession({ sessionId: "reload-idle" });
	await incoming.start({ reason: "reload" });

	assert.deepEqual(incoming.state.notifications, []);
});

// The user chose these, and the session that follows is another conversation or ends the process.
for (const reason of ["quit", "new", "resume", "fork"] as const) {
	test(`ending a handoff with a ${reason} shows nothing in the session that follows`, async () => {
		const outgoing = loadedSession({ idle: true, sessionId: `reload-${reason}` });
		await outgoing.beforeCompact({ reason: "manual", branchEntries: [] });
		await outgoing.compactFailed({ reason: "manual", aborted: true });
		await outgoing.shutdown({ reason });
		assert.equal(outgoing.state.notifications.length, 1);

		const incoming = loadedSession({ sessionId: `reload-${reason}` });
		await incoming.start({ reason: "reload" });

		assert.deepEqual(incoming.state.notifications, []);
	});
}

test("the failure a reload left is shown to the session that reload starts and to no other", async () => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-owner" });
	await outgoing.beforeCompact({ reason: "manual", branchEntries: [] });
	await outgoing.compactFailed({ reason: "manual", aborted: true });
	await outgoing.shutdown({ reason: "reload" });

	const otherSession = loadedSession({ sessionId: "reload-other" });
	await otherSession.start({ reason: "reload" });
	const ownSession = loadedSession({ sessionId: "reload-owner" });
	await ownSession.start({ reason: "reload" });

	assert.deepEqual(otherSession.state.notifications, []);
	assert.deepEqual(ownSession.state.notifications, [], "the first session to start took the notice");
});

test("a session that starts for another reason does not show the failure a reload left", async () => {
	const outgoing = loadedSession({ idle: true, sessionId: "reload-reason" });
	await outgoing.beforeCompact({ reason: "manual", branchEntries: [] });
	await outgoing.compactFailed({ reason: "manual", aborted: true });
	await outgoing.shutdown({ reason: "reload" });

	const resumed = loadedSession({ sessionId: "reload-reason" });
	await resumed.start({ reason: "resume" });
	const reloaded = loadedSession({ sessionId: "reload-reason" });
	await reloaded.start({ reason: "reload" });

	assert.deepEqual(resumed.state.notifications, []);
	assert.deepEqual(reloaded.state.notifications, [], "the notice does not wait for a later reload");
});
