import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { requiredHandoffHeadings } from "../handoff-headings.ts";
import handoffCompaction from "../index.ts";

function handoffDocument() {
	return requiredHandoffHeadings.map((heading) => `## ${heading}\n\ncontent`).join("\n\n");
}

async function settleHandoffWith(document: string) {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const notifications: string[] = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify(message: string) { notifications.push(message); } },
		compact() { compactCalls++; },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	const handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	try {
		writeFileSync(handoffPath, document);
		await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
		await settled({} as never, ctx as never);
	} finally {
		rmSync(handoffPath, { force: true });
	}
	return { compactCalls, notifications };
}

function orchestrationId(data: unknown): string {
	if (typeof data !== "object" || data === null || !("orchestrationId" in data)) assert.fail("coordination event has no orchestration ID");
	const id = data.orchestrationId;
	assert.equal(typeof id, "string");
	assert.ok(id.trim());
	return id;
}

test("manual compaction writes a handoff before replacing context", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let activeTools = ["read", "write"];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => activeTools,
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	let handoffPath: string | undefined;
	let compaction: { onComplete?: () => void } | undefined;
	const ctx = {
		isIdle: () => true,
		compact(options: { onComplete?: () => void }) { compaction = options; },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	const first = await beforeCompact({
		reason: "manual",
		branchEntries: [{ type: "message", message: { role: "user", content: "Initial request" } }],
		customInstructions: "Keep the API stable",
	} as never, ctx as never);
	assert.deepEqual(first, { cancel: true });
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	assert.equal(messages.length, 1);
	assert.match(messages[0] ?? "", /## Initial prompt\n\nInitial request/);
	assert.match(messages[0] ?? "", /## Optional focus\n\nKeep the API stable/);
	// The handoff keeps ownership of compaction when write goes inactive while the handoff turn runs.
	activeTools = ["read"];
	assert.deepEqual(await beforeCompact({ reason: "threshold", preparation: { tokensBefore: 42 } } as never, ctx as never), { cancel: true });
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument().replaceAll("\n", "\r\n"));
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.ok(compaction);
	// While the replacement is pending, competing compactions are cancelled whether write is active or not.
	activeTools = ["write"];
	const automatic = await beforeCompact({ reason: "threshold", preparation: { tokensBefore: 42 } } as never, ctx as never);
	assert.deepEqual(automatic, { cancel: true });
	activeTools = ["read"];
	assert.deepEqual(await beforeCompact({ reason: "overflow", preparation: { tokensBefore: 42 } } as never, ctx as never), { cancel: true });
	const replacement = await beforeCompact({
		reason: "manual",
		preparation: { tokensBefore: 42 },
	} as never, ctx as never);
	assert.deepEqual(replacement, {
		compaction: {
			summary: "The prior task state was externalized. Follow the next user message.",
			firstKeptEntryId: "handoff-boundary",
			tokensBefore: 42,
		},
	});
	compaction.onComplete?.();
	assert.equal(messages.at(-1), `Read and follow ${handoffPath}`);
	assert.match(readFileSync(handoffPath, "utf8"), /^## Goal and constraints/m);
});

for (const [label, prompt] of [
	["extra headings", "Original request\n\n## 1. Preflight\n\nInspect the checkout."],
	["a leading heading", "## 1. Preflight\n\nInspect the checkout."],
	["a required heading name", "Original request\n\n## References\n\nRead the plan."],
	["fenced headings", "Original request\n\n````markdown\n## Current state\n\nExample state.\n```\n## References\n\nExample reference.\n````"],
] as const) {
	test(`handoff compaction accepts ${label} in the initial prompt`, async (t) => {
		const handlers = new Map<string, (event: never, ctx: never) => unknown>();
		const messages: string[] = [];
		let compactCalls = 0;
		const pi = {
			on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
			getActiveTools: () => ["write"],
			sendUserMessage(message: string) { messages.push(message); },
			appendEntry() {},
		} as unknown as ExtensionAPI;
		const ctx = {
			isIdle: () => true,
			hasUI: true,
			ui: { notify() {} },
			compact() { compactCalls++; },
			sessionManager: { getLeafId: () => "handoff-boundary" },
		};
		let handoffPath: string | undefined;
		t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

		handoffCompaction(pi);
		const beforeCompact = handlers.get("session_before_compact");
		const compactFailed = handlers.get("session_compact_failed");
		const toolResult = handlers.get("tool_result");
		const settled = handlers.get("agent_settled");
		assert.ok(beforeCompact);
		assert.ok(compactFailed);
		assert.ok(toolResult);
		assert.ok(settled);

		await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
		await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
		handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
		assert.ok(handoffPath);
		writeFileSync(handoffPath, handoffDocument().replace("## Initial prompt\n\ncontent", `## Initial prompt\n\n${prompt}`));
		await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
		await settled({} as never, ctx as never);

		assert.equal(compactCalls, 1);
	});
}

for (const [label, annotated] of [
	["a parenthetical", "Current state (verified 2026-12-02 unless noted)"],
	["a colon", "Current state: verified 2026-12-02"],
	["a hyphen", "Current state - verified 2026-12-02"],
	["an en dash", "Current state \u2013 verified 2026-12-02"],
	["an em dash", "Current state \u2014 verified 2026-12-02"],
] as const) {
	test(`handoff compaction accepts a required heading followed by ${label}`, async () => {
		const document = handoffDocument().replace("## Current state\n", `## ${annotated}\n`);

		assert.deepEqual(await settleHandoffWith(document), { compactCalls: 1, notifications: [] });
	});
}

test("handoff compaction accepts an annotation on every required heading", async () => {
	const document = requiredHandoffHeadings.map((heading) => `## ${heading} (updated 2026-12-02)\n\ncontent`).join("\n\n");

	assert.deepEqual(await settleHandoffWith(document), { compactCalls: 1, notifications: [] });
});

test("handoff compaction ignores headings after the last required section", async () => {
	const document = `${handoffDocument()}\n\n## undefined (notes)\n\ncontent\n\n## Appendix\n\ncontent`;

	assert.deepEqual(await settleHandoffWith(document), { compactCalls: 1, notifications: [] });
});

for (const [label, lookalike] of [
	["a longer last word", "## Current statement\n\ncontent"],
	["a following word", "## Current state machine\n\ncontent"],
	["a following digit", "## Current state2\n\ncontent"],
	["a different case", "## current state (verified)\n\ncontent"],
	["an annotated heading inside a fence", "```markdown\n## Current state (verified)\n\ncontent\n```"],
] as const) {
	test(`handoff compaction rejects ${label} in place of a required heading`, async () => {
		const document = handoffDocument().replace("## Current state\n\ncontent", lookalike);

		assert.deepEqual(await settleHandoffWith(document), {
			compactCalls: 0,
			notifications: ["Handoff compaction failed before context replacement: the handoff file is invalid. The conversation was not compacted."],
		});
	});
}

test("handoff compaction fails after a write to another path", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
		compact() { assert.fail("must not compact after a write to another path"); },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	await toolResult({ toolName: "write", input: { path: "/tmp/not-the-handoff.md" }, isError: false } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.deepEqual(notifications, [{
		message: "Handoff compaction failed before context replacement: the handoff file was not written successfully. The conversation was not compacted.",
		type: "error",
	}]);
	assert.equal(messages.length, 1);
});

test("handoff compaction fails after a failed write", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify() {} },
		compact() { compactCalls++; },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	let handoffPath: string | undefined;
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: true } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.equal(compactCalls, 0);
});

test("handoff compaction fails when required headings are empty", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
		compact() { assert.fail("must not compact an invalid handoff"); },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	let handoffPath: string | undefined;
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, requiredHandoffHeadings.map((heading) => (
		heading === "Current state" ? `## ${heading}\n\n## Extra` : `## ${heading}\n\ncontent`
	)).join("\n\n"));
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.deepEqual(notifications, [{
		message: "Handoff compaction failed before context replacement: the handoff file is invalid. The conversation was not compacted.",
		type: "error",
	}]);
	assert.equal(messages.length, 1);
});

test("handoff compaction fails after an interrupted handoff turn", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
		compact() { compactCalls++; },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	let handoffPath: string | undefined;
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const agentEnd = handlers.get("agent_end");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await agentEnd?.({ messages: [{ role: "assistant", stopReason: "aborted" }] } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.equal(compactCalls, 0);
	assert.deepEqual(notifications, [{
		message: "Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
		type: "error",
	}]);
});

test("handoff compaction does not replace context before settlement", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		compact() { compactCalls++; },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	let handoffPath: string | undefined;
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const agentEnd = handlers.get("agent_end");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await agentEnd?.({ messages: [{ role: "assistant", stopReason: "stop" }] } as never, ctx as never);

	assert.equal(compactCalls, 0);
	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never), { cancel: true });
});

test("handoff compaction invalidates pending work on session shutdown", async () => {
	for (const reason of ["quit", "reload", "new", "resume", "fork"] as const) {
		const handlers = new Map<string, (event: never, ctx: never) => unknown>();
		const messages: string[] = [];
		const notifications: Array<{ message: string; type?: string }> = [];
		let compactCalls = 0;
		const pi = {
			on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
			getActiveTools: () => ["write"],
			sendUserMessage(message: string) { messages.push(message); },
			appendEntry() {},
		} as unknown as ExtensionAPI;
		const ctx = {
			isIdle: () => true,
			hasUI: true,
			ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
			compact() { compactCalls++; },
			sessionManager: { getLeafId: () => "handoff-boundary" },
		};

		handoffCompaction(pi);
		const beforeCompact = handlers.get("session_before_compact");
		const compactFailed = handlers.get("session_compact_failed");
		const toolResult = handlers.get("tool_result");
		const shutdown = handlers.get("session_shutdown");
		const settled = handlers.get("agent_settled");
		assert.ok(beforeCompact);
		assert.ok(compactFailed);
		assert.ok(toolResult);
		assert.ok(settled);

		await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
		await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
		const handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
		assert.ok(handoffPath);
		writeFileSync(handoffPath, handoffDocument());
		await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
		await shutdown?.({ reason } as never, ctx as never);
		await settled({} as never, ctx as never);
		rmSync(handoffPath, { force: true });

		const failureReason = {
			quit: "the session was shut down",
			reload: "the session was reloaded",
			new: "the session was replaced",
			resume: "the session was resumed",
			fork: "the session was forked",
		}[reason];
		assert.equal(compactCalls, 0, reason);
		assert.deepEqual(notifications, [{
			message: `Handoff compaction failed before context replacement: ${failureReason}. The conversation was not compacted.`,
			type: "error",
		}], reason);
	}
});

test("handoff compaction blocks competing compactions while generation is pending", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
	} as unknown as ExtensionAPI;

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	assert.ok(beforeCompact);

	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [] } as never, {} as never), { cancel: true });
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] } as never, {} as never), { cancel: true });
});

test("handoff compaction leaves compaction to Pi when the write tool is inactive", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["read"],
		getAllTools: () => [{ name: "write" }],
		sendUserMessage() { assert.fail("must not generate a handoff without an active write tool"); },
		appendEntry() { assert.fail("must not record a failure when Pi compacts"); },
		events: { emit() { assert.fail("must not hold Powerline when Pi compacts"); } },
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: { notify() { assert.fail("must not report a failure when Pi compacts"); } },
		sessionManager: { getSessionId: () => "session-1" },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const input = handlers.get("input");
	assert.ok(beforeCompact);
	assert.ok(input);

	assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never), undefined);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." } as never, ctx as never), { action: "continue" });
});

test("a failed automatic attempt leaves Pi's compaction to Pi whether or not the write tool is active", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let activeTools = ["write"];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => activeTools,
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = { isIdle: () => true, hasPendingMessages: () => false, hasUI: true, ui: { notify() {} } };

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(settled);

	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] } as never, ctx as never), { cancel: true });
	await compactFailed({ reason: "threshold", aborted: true } as never, ctx as never);
	await settled({} as never, ctx as never);
	assert.equal(messages.length, 1);
	assert.equal(await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never), undefined);

	activeTools = ["read"];
	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] } as never, ctx as never), undefined);
	assert.equal(await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never), undefined);

	activeTools = ["write"];
	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] } as never, ctx as never), undefined);
	await compactFailed({ reason: "threshold", aborted: true } as never, ctx as never);
	assert.equal(messages.length, 1, "the failed attempt must still suppress a retry");
});

type Compaction = { customInstructions?: string; onComplete?: () => void; onError?: (error: Error) => void };

// A handoff session whose active tools the test can change. It records what Powerline would see and what Pi was asked to do.
function handoffSession(options: { idle?: boolean; compactThrows?: boolean } = {}) {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const state = {
		tools: ["read", "write"],
		idle: options.idle ?? true,
		messages: [] as string[],
		compactions: [] as Compaction[],
		events: [] as Array<{ kind: string; sessionId: string; orchestrationId: string; reason?: string }>,
		notifications: [] as Array<{ message: string; type?: string }>,
		entries: [] as Array<{ type: string; data: unknown }>,
	};
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => state.tools,
		sendUserMessage(message: string) { state.messages.push(message); },
		appendEntry(type: string, data: unknown) { state.entries.push({ type, data }); },
		events: { emit(_channel: string, data: never) { state.events.push(data); } },
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => state.idle,
		hasPendingMessages: () => false,
		hasUI: true,
		ui: { notify(message: string, type?: string) { state.notifications.push({ message, type }); } },
		compact(compaction: Compaction) {
			if (options.compactThrows) throw new Error("stale context");
			state.compactions.push(compaction);
		},
		sessionManager: { getLeafId: () => "handoff-boundary", getSessionId: () => "session-1" },
	};

	handoffCompaction(pi);
	const hook = (name: string) => {
		const handler = handlers.get(name);
		assert.ok(handler, name);
		return async (event: object = {}) => handler(event as never, ctx as never);
	};
	return {
		state,
		beforeCompact: hook("session_before_compact"),
		compactFailed: hook("session_compact_failed"),
		toolResult: hook("tool_result"),
		agentEnd: hook("agent_end"),
		beforeAgentStart: hook("before_agent_start"),
		agentStart: hook("agent_start"),
		settled: hook("agent_settled"),
		input: hook("input"),
		handoffPath: () => state.messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1],
		// Pi's compaction starts one macrotask after the fallback is chosen.
		compactionStarted: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
	};
}

// The orchestration held Powerline once and released it once, without a failure.
function assertReleased(state: ReturnType<typeof handoffSession>["state"]) {
	assert.deepEqual(state.events.map((event) => event.kind), ["hold", "release"]);
	assert.equal(state.events[1]?.orchestrationId, state.events[0]?.orchestrationId);
	assert.deepEqual(state.notifications, []);
	assert.deepEqual(state.entries.filter((entry) => entry.type === "handoff-compaction-failure"), []);
}

test("handoff compaction falls back to Pi's built-in compaction when the write tool becomes inactive after cancellation", async () => {
	const { state, beforeCompact, compactFailed, compactionStarted, input } = handoffSession();

	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [], customInstructions: " Keep the API stable " }), { cancel: true });
	state.tools = ["read"];
	await compactFailed({ reason: "manual", aborted: true });
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" }, "input waits until Pi's compaction starts");
	assert.deepEqual(state.notifications, [{ message: "Compaction is in progress. Wait for it to finish.", type: "error" }]);
	state.notifications.length = 0;
	await compactionStarted();

	assert.deepEqual(state.messages, [], "no handoff turn without write");
	assert.deepEqual(state.compactions.map(({ customInstructions }) => customInstructions), ["Keep the API stable"]);
	assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] }), undefined, "Pi must be allowed to compact");
	assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true }, "competing requests wait");
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" }, "Pi guards input while it compacts");

	state.compactions[0]?.onComplete?.();
	assertReleased(state);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
	assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] }), undefined, "no operation is left behind");
});

// A native threshold or overflow request arrives while Pi is busy and the extension has no run to cut, so the handoff waits for Pi to settle.
// Compacting before then would abort the run. The write-loss integration tests cover the threshold that cuts a live run.
for (const [label, lostBeforeCancellation] of [["before the cancellation is confirmed", true], ["while the run waits to settle", false]] as const) {
	test(`handoff compaction waits for the original run to settle when the write tool becomes inactive ${label}`, async () => {
		const { state, beforeCompact, compactFailed, compactionStarted, settled } = handoffSession({ idle: false });

		assert.deepEqual(await beforeCompact({ reason: "threshold", branchEntries: [] }), { cancel: true });
		if (lostBeforeCancellation) state.tools = ["read"];
		await compactFailed({ reason: "threshold", aborted: true });
		if (!lostBeforeCancellation) state.tools = ["read"];
		await compactionStarted();
		assert.equal(state.compactions.length, 0, "compacting now would abort the running turn");

		await settled();
		await compactionStarted();
		assert.deepEqual(state.messages, [], "the handoff turn must not start without write");
		assert.equal(state.compactions.length, 1);
		state.compactions[0]?.onComplete?.();
		assertReleased(state);
	});
}

test("an aborted original run still cancels the handoff when the write tool is inactive", async () => {
	const { state, beforeCompact, compactFailed, compactionStarted, settled } = handoffSession({ idle: false });

	await beforeCompact({ reason: "threshold", branchEntries: [] });
	state.tools = ["read"];
	await compactFailed({ reason: "threshold", aborted: true });
	await settled({ aborted: true });
	await compactionStarted();

	assert.deepEqual(state.compactions, []);
	assert.deepEqual(state.notifications, [{
		message: "Handoff compaction failed before context replacement: the original run was aborted. The conversation was not compacted.",
		type: "error",
	}]);
	assert.deepEqual(state.events.map((event) => event.kind), ["hold", "failure"]);
});

for (const [label, writeResult] of [
	["no write", undefined],
	["a failed write", (path: string) => ({ path, isError: true })],
	["a write to another path", () => ({ path: "/tmp/not-the-handoff.md", isError: false })],
] as const) {
	test(`handoff compaction falls back when the write tool becomes inactive during the handoff turn after ${label}`, async () => {
		const { state, beforeCompact, compactFailed, compactionStarted, toolResult, settled, handoffPath } = handoffSession();

		await beforeCompact({ reason: "manual", branchEntries: [], customInstructions: "Keep the API stable" });
		await compactFailed({ reason: "manual", aborted: true });
		assert.equal(state.messages.length, 1, "the handoff turn starts while write is active");
		const path = handoffPath();
		assert.ok(path);
		state.tools = ["read"];
		const result = writeResult?.(path);
		if (result) await toolResult({ toolName: "write", input: { path: result.path }, isError: result.isError });
		await settled();
		await compactionStarted();

		assert.equal(state.messages.length, 1);
		assert.deepEqual(state.compactions.map(({ customInstructions }) => customInstructions), ["Keep the API stable"]);
		assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] }), undefined, "Pi must be allowed to compact");
		state.compactions[0]?.onComplete?.();
		assertReleased(state);
	});
}

test("an aborted handoff turn still fails when the write tool is inactive", async () => {
	const { state, beforeCompact, compactFailed, compactionStarted, agentEnd, settled } = handoffSession();

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	state.tools = ["read"];
	await agentEnd({ messages: [{ role: "assistant", stopReason: "aborted" }] });
	await settled();
	await compactionStarted();

	assert.deepEqual(state.compactions, []);
	assert.deepEqual(state.notifications, [{
		message: "Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
		type: "error",
	}]);
	assert.deepEqual(state.events.map((event) => event.kind), ["hold", "failure"]);
});

test("handoff compaction completes when the write tool becomes inactive after the document is written", async (t) => {
	const { state, beforeCompact, compactFailed, compactionStarted, toolResult, beforeAgentStart, agentStart, settled, input, handoffPath } = handoffSession();
	t.after(() => { const path = handoffPath(); if (path) rmSync(path, { force: true }); });

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	const path = handoffPath();
	assert.ok(path);
	writeFileSync(path, handoffDocument());
	await toolResult({ toolName: "write", input: { path }, isError: false });
	state.tools = ["read"];
	await settled();
	await compactionStarted();

	assert.equal(state.compactions.length, 1, "only the replacement compaction must start");
	assert.deepEqual(await beforeCompact({ reason: "manual", preparation: { tokensBefore: 42 } }), {
		compaction: {
			summary: "The prior task state was externalized. Follow the next user message.",
			firstKeptEntryId: "handoff-boundary",
			tokensBefore: 42,
		},
	});
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "handled" });
	state.notifications.length = 0;
	state.compactions[0]?.onComplete?.();
	assert.equal(state.messages.at(-1), `Read and follow ${path}`);
	await beforeAgentStart({ prompt: `Read and follow ${path}` });
	await agentStart();
	await settled();

	assertReleased(state);
	assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
});

test("an invalid handoff document still fails when the write tool becomes inactive after the write", async (t) => {
	const { state, beforeCompact, compactFailed, compactionStarted, toolResult, settled, handoffPath } = handoffSession();
	t.after(() => { const path = handoffPath(); if (path) rmSync(path, { force: true }); });

	await beforeCompact({ reason: "manual", branchEntries: [] });
	await compactFailed({ reason: "manual", aborted: true });
	const path = handoffPath();
	assert.ok(path);
	writeFileSync(path, "## Goal and constraints\n\nOnly one section.");
	await toolResult({ toolName: "write", input: { path }, isError: false });
	state.tools = ["read"];
	await settled();
	await compactionStarted();

	assert.deepEqual(state.compactions, []);
	assert.deepEqual(state.notifications, [{
		message: "Handoff compaction failed before context replacement: the handoff file is invalid. The conversation was not compacted.",
		type: "error",
	}]);
});

for (const failure of ["rejects", "throws"] as const) {
	test(`handoff compaction reports a built-in fallback compaction that ${failure} and releases Powerline`, async () => {
		const { state, beforeCompact, compactFailed, compactionStarted, input } = handoffSession({ compactThrows: failure === "throws" });

		await beforeCompact({ reason: "manual", branchEntries: [] });
		state.tools = ["read"];
		await compactFailed({ reason: "manual", aborted: true });
		await compactionStarted();
		state.compactions[0]?.onError?.(new Error("model unavailable"));

		const reason = failure === "rejects" ? "Pi's built-in compaction failed: model unavailable" : "Pi's built-in compaction could not be started";
		assert.deepEqual(state.notifications, [{
			message: `Handoff compaction failed before context replacement: ${reason}. The conversation was not compacted.`,
			type: "error",
		}]);
		assert.deepEqual(state.events.map((event) => event.kind), ["hold", "failure"]);
		assert.equal(state.events[1]?.orchestrationId, state.events[0]?.orchestrationId);
		assert.deepEqual(await input({ source: "interactive", text: "Keep working." }), { action: "continue" });
	});
}

test("handoff compaction fails when its cancellation is not aborted", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage() { assert.fail("must not generate a handoff after a failed cancellation"); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: false } as never, ctx as never);
	const message = "Handoff compaction failed before context replacement: the original compaction was not aborted. The conversation was not compacted.";
	assert.deepEqual(notifications, [{ message, type: "error" }]);
});

test("handoff compaction writes failures to stderr without a UI", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const errors: string[] = [];
	const originalError = console.error;
	console.error = (message: unknown) => { errors.push(String(message)); };
	t.after(() => { console.error = originalError; });
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage() { assert.fail("must not start a handoff turn when the session shuts down first"); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	// Only a TUI session hands off, and it has a UI. The fallback keeps a failure visible if that ever changes.
	const ctx = {
		mode: "tui",
		hasUI: false,
		ui: { notify() { assert.fail("must not notify without a UI"); } },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const shutdown = handlers.get("session_shutdown");
	assert.ok(beforeCompact);
	assert.ok(shutdown);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await shutdown({ reason: "quit" } as never, ctx as never);
	const message = "Handoff compaction failed before context replacement: the session was shut down. The conversation was not compacted.";
	assert.deepEqual(errors, [message]);
});

test("automatic threshold starts one handoff at 90 percent of the active context window", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let compactCalls = 0;
	let tokens = 179_999;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens, contextWindow: 200_000, percent: (tokens / 200_000) * 100 }),
		compact() { compactCalls++; },
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	assert.ok(turnEnd);

	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 0);

	tokens = 180_000;
	await turnEnd({} as never, ctx as never);
	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 1);
	assert.equal(messages.length, 0);
});

// A loaded extension in a session whose usage stays above the automatic cutoff and whose tool set the test can change.
function automaticSession(tools: string[]) {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const state = { tools, compactCalls: 0, messages: [] as string[] };
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => state.tools,
		sendUserMessage(message: string) { state.messages.push(message); },
		appendEntry() { assert.fail("must not record a failure"); },
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		isIdle: () => true,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000, percent: 90 }),
		compact() { state.compactCalls++; },
	};

	handoffCompaction(pi);
	const hook = (name: string) => {
		const handler = handlers.get(name);
		assert.ok(handler, name);
		return async (event: object) => handler(event as never, ctx as never);
	};
	return {
		state,
		turnEnd: hook("turn_end"),
		beforeCompact: hook("session_before_compact"),
		compactFailed: hook("session_compact_failed"),
	};
}

test("the automatic trigger leaves compaction to Pi until the write tool is active", async () => {
	const { state, turnEnd } = automaticSession(["read"]);

	await turnEnd({});
	await turnEnd({});
	assert.equal(state.compactCalls, 0);

	state.tools = ["write"];
	await turnEnd({});
	await turnEnd({});
	assert.equal(state.compactCalls, 1);
});

async function sessionAfterDiscardingAutomaticTrigger() {
	const session = automaticSession(["write"]);
	await session.turnEnd({});
	assert.equal(session.state.compactCalls, 1, "the trigger must fire");
	session.state.tools = ["read"];
	assert.equal(await session.beforeCompact({ reason: "manual", branchEntries: [] }), undefined);
	session.state.tools = ["write"];
	return session;
}

test("a discarded automatic trigger does not suppress the next one while usage stays above the cutoff", async () => {
	const { state, turnEnd } = await sessionAfterDiscardingAutomaticTrigger();

	await turnEnd({});
	assert.equal(state.compactCalls, 2);
});

for (const reason of ["threshold", "overflow"] as const) {
	test(`a discarded automatic trigger does not make the guard cancel a later ${reason} handoff`, async () => {
		const { state, beforeCompact, compactFailed } = await sessionAfterDiscardingAutomaticTrigger();

		assert.deepEqual(await beforeCompact({ reason, branchEntries: [] }), { cancel: true });
		await compactFailed({ reason, aborted: true });
		assert.equal(state.messages.length, 1, "the handoff must start");
	});
}

test("automatic handoff reports a compaction setup failure once", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000, percent: 90 }),
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
		compact(options?: { onError?: (error: Error) => void }) {
			compactCalls++;
			options?.onError?.(new Error("automatic compaction could not start"));
		},
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	assert.ok(turnEnd);

	await turnEnd({} as never, ctx as never);
	await turnEnd({} as never, ctx as never);

	assert.equal(compactCalls, 1);
	assert.deepEqual(notifications, [{
		message: "Handoff compaction failed before context replacement: the automatic compaction could not be started. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
		type: "error",
	}]);
});

test("stale automatic compaction errors do not fail a later attempt", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const onErrors: Array<(error: Error) => void> = [];
	let activeTools = ["write"];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => activeTools,
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000, percent: 90 }),
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
		compact(options?: { onError?: (error: Error) => void }) {
			assert.ok(options?.onError);
			onErrors.push(options.onError);
		},
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	const beforeCompact = handlers.get("session_before_compact");
	assert.ok(turnEnd);
	assert.ok(beforeCompact);

	await turnEnd({} as never, ctx as never);
	// Pi compacts in place of the first attempt, so the next trigger starts a second one.
	activeTools = ["read"];
	assert.equal(await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never), undefined);
	activeTools = ["write"];
	await turnEnd({} as never, ctx as never);
	onErrors[0]?.(new Error("stale first failure"));

	assert.equal(onErrors.length, 2);
	assert.deepEqual(notifications, []);
	onErrors[1]?.(new Error("second failure"));
	assert.equal(notifications.length, 1);
});

test("automatic threshold uses 90 percent for small context windows", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	let compactCalls = 0;
	let tokens = 899;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		model: { contextWindow: 1_000 },
		getContextUsage: () => ({ tokens, contextWindow: 1_000, percent: (tokens / 1_000) * 100 }),
		compact() { compactCalls++; },
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	assert.ok(turnEnd);

	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 0);

	tokens = 900;
	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 1);
});

test("automatic handoff starts at 90 percent regardless of model", async () => {
	for (const [id, contextWindow, threshold] of [
		["claude-sonnet-5", 1_000_000, 900_000],
		["anthropic/claude-opus-5-5", 1_048_576, 943_719],
		["anthropic.claude-fable-5-1-v1:0", 1_000_000, 900_000],
		["claude-sonnet-5", 200_000, 180_000],
		["gpt-6.1-sol", 1_000_000, 900_000],
	] as const) {
		const handlers = new Map<string, (event: never, ctx: never) => unknown>();
		let compactCalls = 0;
		let tokens = threshold - 1;
		const pi = {
			on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
			getActiveTools: () => ["write"],
			appendEntry() {},
		} as unknown as ExtensionAPI;
		const ctx = {
			hasPendingMessages: () => false,
			model: { id, contextWindow },
			getContextUsage: () => ({ tokens, contextWindow, percent: tokens / contextWindow * 100 }),
			compact() { compactCalls++; },
		};

		handoffCompaction(pi);
		const turnEnd = handlers.get("turn_end");
		assert.ok(turnEnd);
		await turnEnd({} as never, ctx as never);
		assert.equal(compactCalls, 0, id);
		tokens = threshold;
		await turnEnd({} as never, ctx as never);
		assert.equal(compactCalls, 1, id);
	}
});

for (const aborted of [false, true, undefined]) {
	test(`an earlier native threshold ${aborted ? "preserves context when the user aborts before settlement" : aborted === undefined ? "starts after settlement on older Pi" : "waits for the original run to settle"}`, async () => {
		const handlers = new Map<string, (event: never, ctx: never) => unknown>();
		const messages: string[] = [];
		const pi = {
			on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
			getActiveTools: () => ["write"],
			sendUserMessage(message: string) { messages.push(message); },
			appendEntry() {},
		} as unknown as ExtensionAPI;
		const notifications: string[] = [];
		const ctx = {
			hasPendingMessages: () => false,
			isIdle: () => false,
			hasUI: true,
			ui: { notify(message: string) { notifications.push(message); } },
		};

		handoffCompaction(pi);
		const beforeCompact = handlers.get("session_before_compact");
		const compactFailed = handlers.get("session_compact_failed");
		const settled = handlers.get("agent_settled");
		assert.ok(beforeCompact);
		assert.ok(compactFailed);
		assert.ok(settled);

		const result = await beforeCompact({ reason: "threshold", branchEntries: [] } as never, ctx as never);
		assert.deepEqual(result, { cancel: true });
		await compactFailed({ reason: "threshold", aborted: true } as never, ctx as never);
		assert.equal(messages.length, 0);
		await settled(aborted === undefined ? {} as never : { aborted } as never, ctx as never);
		assert.equal(messages.length, aborted ? 0 : 1);
		assert.deepEqual(notifications, aborted
			? ["Handoff compaction failed before context replacement: the original run was aborted. The conversation was not compacted."]
			: []);
	});
}

test("a model switch recalculates later automatic checks without restarting handoff", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	let compactCalls = 0;
	let model = { contextWindow: 200_000 };
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		get model() { return model; },
		getContextUsage: () => ({ tokens: 100_000, contextWindow: model.contextWindow, percent: 50 }),
		compact() { compactCalls++; },
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	assert.ok(turnEnd);

	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 0);

	model = { contextWindow: 100_000 };
	await turnEnd({} as never, ctx as never);
	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 1);
});

test("automatic handoff follows the manual handoff workflow through continuation", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const compactions: Array<{ onComplete?: () => void }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		isIdle: () => true,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000, percent: 90 }),
		compact(options: { onComplete?: () => void }) { compactions.push(options); },
		sessionManager: { getLeafId: () => "handoff-boundary" },
	};
	let handoffPath: string | undefined;
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const settled = handlers.get("agent_settled");
	assert.ok(turnEnd);
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(settled);

	await turnEnd({} as never, ctx as never);
	assert.equal(compactions.length, 1);
	assert.deepEqual(await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never), { cancel: true });
	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await settled({} as never, ctx as never);

	assert.equal(compactions.length, 2);
	assert.deepEqual(await beforeCompact({ reason: "manual", preparation: { tokensBefore: 42 } } as never, ctx as never), {
		compaction: {
			summary: "The prior task state was externalized. Follow the next user message.",
			firstKeptEntryId: "handoff-boundary",
			tokensBefore: 42,
		},
	});
	compactions[1]?.onComplete?.();
	assert.equal(messages.at(-1), `Read and follow ${handoffPath}`);
});

test("failed automatic handoff attempts are not retried by duplicate triggers", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	let compactCalls = 0;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		model: { contextWindow: 200_000 },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: 200_000, percent: 90 }),
		compact() { compactCalls++; },
		hasUI: true,
		ui: { notify() {} },
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	assert.ok(turnEnd);
	assert.ok(beforeCompact);
	assert.ok(compactFailed);

	await turnEnd({} as never, ctx as never);
	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: false } as never, ctx as never);
	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 1);

	assert.equal(await beforeCompact({ reason: "threshold", branchEntries: [] } as never, ctx as never), undefined);
	await compactFailed({ reason: "threshold", aborted: true } as never, ctx as never);
	assert.equal(await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never), undefined);
	await compactFailed({ reason: "overflow", aborted: true } as never, ctx as never);
	assert.equal(messages.length, 0);
});

test("model switches do not reset an active automatic handoff attempt", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	let compactCalls = 0;
	let model = { contextWindow: 200_000 };
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasPendingMessages: () => false,
		get model() { return model; },
		getContextUsage: () => ({ tokens: 180_000, contextWindow: model.contextWindow, percent: 90 }),
		compact() { compactCalls++; },
		hasUI: true,
		ui: { notify() {} },
	};

	handoffCompaction(pi);
	const turnEnd = handlers.get("turn_end");
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	assert.ok(turnEnd);
	assert.ok(beforeCompact);
	assert.ok(compactFailed);

	await turnEnd({} as never, ctx as never);
	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	model = { contextWindow: 400_000 };
	await turnEnd({} as never, ctx as never);
	await compactFailed({ reason: "manual", aborted: false } as never, ctx as never);
	model = { contextWindow: 200_000 };
	await turnEnd({} as never, ctx as never);
	assert.equal(compactCalls, 1);
});

test("provider overflow starts one handoff without replacing context first", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const messages: string[] = [];
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	assert.ok(beforeCompact);

	const compactFailed = handlers.get("session_compact_failed");
	assert.ok(compactFailed);
	const result = await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never);
	assert.deepEqual(result, { cancel: true });
	assert.equal(messages.length, 0);
	await compactFailed({ reason: "overflow", aborted: true } as never, ctx as never);
	assert.equal(messages.length, 1);
	assert.deepEqual(await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never), { cancel: true });
	await compactFailed({ reason: "overflow", aborted: true } as never, ctx as never);
	assert.equal(messages.length, 1);
	assert.deepEqual(notifications, []);
});

test("provider overflow does not interrupt an existing handoff", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	assert.ok(beforeCompact);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	const result = await beforeCompact({ reason: "overflow", branchEntries: [] } as never, ctx as never);

	assert.deepEqual(result, { cancel: true });
	assert.deepEqual(notifications, []);
});

test("handoff holds Powerline until the continuation run starts", async (t) => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const events: Array<{ channel: string; data: unknown }> = [];
	const messages: string[] = [];
	let handoffPath: string | undefined;
	let compaction: { onComplete?: () => void } | undefined;
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		sendUserMessage(message: string) { messages.push(message); },
		appendEntry() {},
		events: { emit(channel: string, data: unknown) { events.push({ channel, data }); } },
	} as unknown as ExtensionAPI;
	const ctx = {
		isIdle: () => true,
		compact(options: { onComplete?: () => void }) { compaction = options; },
		sessionManager: { getLeafId: () => "handoff-boundary", getSessionId: () => "session-1" },
	};
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	const toolResult = handlers.get("tool_result");
	const beforeAgentStart = handlers.get("before_agent_start");
	const agentStart = handlers.get("agent_start");
	const settled = handlers.get("agent_settled");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);
	assert.ok(toolResult);
	assert.ok(beforeAgentStart);
	assert.ok(agentStart);
	assert.ok(settled);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	assert.equal(events.length, 1);
	assert.equal(events[0]?.channel, "pi-handoff-compaction:v1");
	const holdOrchestrationId = orchestrationId(events[0]?.data);
	assert.deepEqual(events[0]?.data, {
		version: 1,
		kind: "hold",
		sessionId: "session-1",
		orchestrationId: holdOrchestrationId,
	});

	await compactFailed({ reason: "manual", aborted: true } as never, ctx as never);
	handoffPath = messages[0]?.match(/^.*\n\n## Handoff path\n\n(.+)$/m)?.[1];
	assert.ok(handoffPath);
	writeFileSync(handoffPath, handoffDocument());
	await toolResult({ toolName: "write", input: { path: handoffPath }, isError: false } as never, ctx as never);
	await settled({} as never, ctx as never);
	compaction?.onComplete?.();
	const continuation = `Read and follow ${handoffPath}`;
	assert.equal(messages.at(-1), continuation);
	assert.equal(events.length, 1);
	await beforeAgentStart({ prompt: continuation } as never, ctx as never);
	assert.equal(events.length, 1);
	await agentStart({} as never, ctx as never);
	assert.deepEqual(events[1], {
		channel: "pi-handoff-compaction:v1",
		data: {
			version: 1,
			kind: "release",
			sessionId: "session-1",
			orchestrationId: holdOrchestrationId,
		},
	});
	await settled({} as never, ctx as never);
	assert.equal(events.length, 2, "the continuation's settlement releases nothing more");
});

test("handoff rejects ordinary input while allowing extension-generated prompts", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const notifications: Array<{ message: string; type?: string }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: { notify(message: string, type?: string) { notifications.push({ message, type }); } },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const input = handlers.get("input");
	assert.ok(beforeCompact);
	assert.ok(input);
	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);

	assert.deepEqual(await input({ source: "interactive", text: "Do not interrupt the handoff." } as never, ctx as never), { action: "handled" });
	assert.deepEqual(
		await input({ source: "extension", text: "Read and follow /tmp/pi-handoff.md" } as never, ctx as never),
		{ action: "continue" },
	);
	const message = "Handoff compaction is in progress. Wait for the continuation prompt to finish.";
	assert.deepEqual(notifications, [{ message, type: "error" }]);
});

test("handoff reports a failed orchestration to Powerline", async () => {
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const events: Array<{ channel: string; data: unknown }> = [];
	const pi = {
		on(event: string, handler: (event: never, ctx: never) => unknown) { handlers.set(event, handler); },
		getActiveTools: () => ["write"],
		appendEntry() {},
		events: { emit(channel: string, data: unknown) { events.push({ channel, data }); } },
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		ui: { notify() {} },
		sessionManager: { getSessionId: () => "session-1" },
	};

	handoffCompaction(pi);
	const beforeCompact = handlers.get("session_before_compact");
	const compactFailed = handlers.get("session_compact_failed");
	assert.ok(beforeCompact);
	assert.ok(compactFailed);

	await beforeCompact({ reason: "manual", branchEntries: [] } as never, ctx as never);
	const holdOrchestrationId = orchestrationId(events[0]?.data);
	await compactFailed({ reason: "manual", aborted: false } as never, ctx as never);
	assert.deepEqual(events[1], {
		channel: "pi-handoff-compaction:v1",
		data: {
			version: 1,
			kind: "failure",
			sessionId: "session-1",
			orchestrationId: holdOrchestrationId,
			reason: "the original compaction was not aborted",
		},
	});
});
