import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import handoffCompaction from "../index.ts";
import { requiredHandoffHeadings } from "../handoff-headings.ts";
import powerlineFooter from "../../pi-powerline-footer/index.ts";
import { clientUi } from "./faux-session.ts";

const handoffExtension: ExtensionFactory = handoffCompaction;
const powerlineExtension: ExtensionFactory = powerlineFooter;
const handoffPromptStart = "Prepare a handoff document";
const coordinationChannel = "pi-handoff-compaction:v1";

function messageText(content: unknown) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => (
			typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string"
		))
		.map((part) => part.text)
		.join("\n");
}

function handoffDocument() {
	return requiredHandoffHeadings.map((heading) => `## ${heading}\n\ncontent`).join("\n\n");
}

// Requests made while Pi compacts are summarization requests. Answer them with the summary and keep the
// scripted replies for the agent's own turns.
function scriptedResponses(agentReplies: FauxResponseStep[], isCompacting: () => boolean, summaryPrompts: string[], summaryError?: string) {
	const pending = [...agentReplies];
	const respond: FauxResponseStep = (context, options, state, model) => {
		if (isCompacting()) {
			summaryPrompts.push(messageText(context.messages.at(-1)?.content));
			return summaryError === undefined
				? fauxAssistantMessage("Built-in summary.")
				: fauxAssistantMessage("", { stopReason: "error", errorMessage: summaryError });
		}
		const reply = pending.shift();
		assert.ok(reply, "the agent made more requests than the test scripted");
		return typeof reply === "function" ? reply(context, options, state, model) : reply;
	};
	return {
		responses: Array.from({ length: agentReplies.length + 4 }, () => respond),
		unusedReplies: () => pending.length,
	};
}

// A session with `read` and `write` active. The faux model has a 10,000-token window, so the extension's own
// automatic trigger fires at 9,000 tokens and Pi's threshold at `10,000 - reserveTokens`.
// `configure` registers handlers before the handoff extension's, so they run first for every event.
async function handoffSession(t: TestContext, options: {
	agentReplies: FauxResponseStep[];
	configure?: (pi: ExtensionAPI) => void;
	extensions?: ExtensionFactory[];
	reserveTokens?: number;
	summaryError?: string;
}) {
	const root = mkdtempSync(join(tmpdir(), "pi-handoff-write-loss-"));
	const previousHome = process.env.HOME;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(root, "agent");
	process.env.HOME = root;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});
	mkdirSync(agentDir, { recursive: true });

	let compacting = false;
	let resolveReleased: (() => void) | undefined;
	const released = new Promise<void>((resolve) => { resolveReleased = resolve; });
	const coordination: string[] = [];
	const reasons: string[] = [];
	const summaryPrompts: string[] = [];
	const script = scriptedResponses(options.agentReplies, () => compacting, summaryPrompts, options.summaryError);
	const faux = fauxProvider({ provider: "pi-handoff-write-loss", models: [{ id: "test-model", contextWindow: 10_000 }] });
	faux.setResponses(script.responses);
	const settingsManager = SettingsManager.inMemory({
		compaction: options.reserveTokens === undefined
			? { enabled: false, keepRecentTokens: 1 }
			: { enabled: true, reserveTokens: options.reserveTokens, keepRecentTokens: 1 },
		retry: { enabled: false },
	}, { projectTrusted: false });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager,
		extensionFactories: [
			(pi) => {
				pi.registerProvider(faux.provider);
				pi.on("session_before_compact", (event) => {
					reasons.push(event.reason);
					compacting = true;
				});
				pi.on("session_compact", () => { compacting = false; });
				pi.on("session_compact_failed", () => { compacting = false; });
				pi.events.on(coordinationChannel, (data) => {
					if (typeof data !== "object" || data === null || !("kind" in data) || typeof data.kind !== "string") return;
					coordination.push(data.kind);
					if (data.kind === "release" || data.kind === "failure") resolveReleased?.();
				});
				options.configure?.(pi);
			},
			handoffExtension,
			...(options.extensions ?? []),
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const manager = SessionManager.inMemory(root);
	manager.appendMessage({ role: "user", content: "Earlier request", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("Earlier response"));
	const { session } = await createAgentSession({
		cwd: root,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: manager,
		tools: ["read", "write"],
	});
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), ["read", "write"]);

	const notifications: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		onError: (error) => { notifications.push(JSON.stringify(error)); },
		uiContext: clientUi(notifications),
	});
	return { root, manager, session, notifications, coordination, released, reasons, summaryPrompts, unusedReplies: script.unusedReplies };
}

// Fails the test instead of hanging when `promise` never settles.
function within(promise: Promise<void>, what: string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), 2_000); }),
	]).finally(() => clearTimeout(timer));
}

// Two earlier turns and a latest request, so Pi's compaction summarizes whole turns and applies the focus to them.
function appendLaterTurns(manager: SessionManager) {
	manager.appendMessage({ role: "user", content: "Middle request", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("Middle response"));
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });
}

function compactionEntries(manager: SessionManager) {
	return manager.getEntries().flatMap((entry) => entry.type === "compaction" ? [entry] : []);
}

function handoffEntries(manager: SessionManager) {
	return manager.getEntries().filter((entry) => (
		entry.type === "custom" && entry.customType.startsWith("handoff-compaction-")
	));
}

// Pi compacted once with its own summary, no handoff turn replaced it, and nothing was reported as a failure.
function assertCompactedByPi(manager: SessionManager, notifications: string[]) {
	const [entry, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.match(entry?.summary ?? "", /Built-in summary\./);
	assert.ok(!entry?.fromHook, "the summary must come from Pi, not from the handoff extension");
	assert.deepEqual(handoffEntries(manager), []);
	assert.deepEqual(notifications, []);
}

// The handoff left no operation behind: ordinary input reaches the agent.
async function assertNoOperationLeft(session: AgentSession, manager: SessionManager, notifications: string[]) {
	await session.prompt("Next task");
	await session.waitForIdle();
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Next task done\./);
}

function handoffPathOf(context: { messages: Array<{ content?: unknown }> }) {
	const path = messageText(context.messages.at(-1)?.content).match(/## Handoff path\n\n(.+)/)?.[1];
	assert.ok(path, "the handoff turn must carry the handoff path");
	return path;
}

// Phase 1: the extension cancelled the compaction and `write` goes inactive before the handoff turn starts.
test("a manual compaction falls back to Pi's built-in compaction when write becomes inactive after cancellation", async (t) => {
	const { manager, session, notifications, coordination, released, reasons, summaryPrompts, unusedReplies } = await handoffSession(t, {
		agentReplies: [fauxAssistantMessage("Next task done.")],
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});
	appendLaterTurns(manager);

	await assert.rejects(session.compact("Keep the API stable"), /Compaction cancelled/);
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(reasons, ["manual", "manual"], "the handoff's cancelled request, then Pi's own");
	assertCompactedByPi(manager, notifications);
	assert.match(summaryPrompts.join("\n"), /Additional focus: Keep the API stable/);
	assert.doesNotMatch(JSON.stringify(manager.getEntries()), new RegExp(handoffPromptStart));
	assert.equal(unusedReplies(), 1, "no handoff turn must run");
	await assertNoOperationLeft(session, manager, notifications);
});

// Same phase, started by the extension's own automatic trigger. It aborts the running turn and fires even though Pi's own
// automatic compaction is off in this session.
test("the automatic trigger falls back to Pi's built-in compaction when write becomes inactive after cancellation", async (t) => {
	const { manager, session, notifications, coordination, released, reasons, unusedReplies } = await handoffSession(t, {
		agentReplies: [fauxAssistantMessage("threshold-token ".repeat(3_000)), fauxAssistantMessage("Next task done.")],
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});

	await session.prompt("Original task");
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(reasons, ["manual", "manual"], "the handoff's cancelled request, then Pi's own");
	assertCompactedByPi(manager, notifications);
	assert.equal(unusedReplies(), 1, "no handoff turn must run");
	await assertNoOperationLeft(session, manager, notifications);
});

// Phase 1, while the original run is still going: Pi's threshold compaction was cancelled. The extension would cut the run
// for a handoff, but it has none without `write`, so the run goes on and Pi compacts at its next check.
test("a native threshold leaves the run and the compaction to Pi when write becomes inactive before the run is cut", async (t) => {
	let preflight = "";
	const { root, manager, session, notifications, coordination, released, reasons, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			() => fauxAssistantMessage(fauxToolCall("write", { path: preflight, content: "x".repeat(28_000) }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Original run settled."),
			fauxAssistantMessage("Next task done."),
		],
		reserveTokens: 3_000,
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});
	preflight = join(root, "preflight.txt");

	await session.prompt("Original task");
	await within(released, "the handoff to end");
	await session.waitForIdle();

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(unusedReplies(), 1, "the original run must finish and no handoff turn must run");
	assert.deepEqual(reasons, ["threshold", "threshold"], "the cancelled request, then Pi's own");
	assertCompactedByPi(manager, notifications);
	await assertNoOperationLeft(session, manager, notifications);
});

// Phase 1 after the extension cut the run: the cut run settles, and Pi compacts in place of the handoff. The run does not resume.
test("a native threshold falls back to Pi's built-in compaction when write becomes inactive after the run was cut", async (t) => {
	let preflight = "";
	const { root, manager, session, notifications, coordination, released, reasons, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			() => fauxAssistantMessage(fauxToolCall("write", { path: preflight, content: "x".repeat(28_000) }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Next task done."),
		],
		reserveTokens: 3_000,
		configure: (pi) => {
			// The cancelled threshold request makes the extension cut the run. The request the cut makes is the one that loses `write`.
			pi.on("session_compact_failed", (event) => { if (event.reason === "manual") pi.setActiveTools(["read"]); });
		},
	});
	preflight = join(root, "preflight.txt");

	await session.prompt("Original task");
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(unusedReplies(), 1, "the cut run must not resume and no handoff turn must run");
	assert.deepEqual(reasons, ["threshold", "manual", "manual"], "Pi's cancelled threshold, the cut's request, then Pi's own");
	assertCompactedByPi(manager, notifications);
	await assertNoOperationLeft(session, manager, notifications);
});

// Phase 1 for a provider overflow, which Pi reports after the failed run ends.
test("a provider overflow falls back to Pi's built-in compaction when write becomes inactive before the run settles", async (t) => {
	const { manager, session, notifications, coordination, released, reasons, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" }),
			fauxAssistantMessage("Next task done."),
		],
		reserveTokens: 1_000,
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});

	await session.prompt("Original task");
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(unusedReplies(), 1, "no handoff turn must run");
	assert.equal(reasons[0], "overflow");
	assert.equal(reasons.at(-1), "manual", "Pi's own compaction comes last");
	assertCompactedByPi(manager, notifications);
	await assertNoOperationLeft(session, manager, notifications);
});

// Pi's own compaction can fail too. The failure is reported once, and the conversation and input are left usable.
test("a built-in compaction that fails after the fallback is reported once and leaves no operation", async (t) => {
	const { manager, session, notifications, coordination, released, unusedReplies } = await handoffSession(t, {
		agentReplies: [fauxAssistantMessage("Next task done.")],
		summaryError: "summary provider down",
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});
	appendLaterTurns(manager);

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(released, "the handoff to end");

	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.deepEqual(notifications, [
		"Handoff compaction failed before context replacement: Pi's built-in compaction failed: Summarization failed: summary provider down. The conversation was not compacted.",
	]);
	assert.deepEqual(compactionEntries(manager), []);
	assert.equal(unusedReplies(), 1, "no handoff turn must run");
	notifications.length = 0;
	await assertNoOperationLeft(session, manager, notifications);
});

// The terminal UI queues what is typed while Pi compacts and submits it as soon as the compaction ends.
test("a prompt queued during the fallback compaction reaches the agent when the compaction ends", async (t) => {
	const { manager, session, notifications, released, unusedReplies } = await handoffSession(t, {
		agentReplies: [fauxAssistantMessage("Queued prompt done.")],
		configure: (pi) => {
			pi.on("session_compact_failed", () => { pi.setActiveTools(["read"]); });
		},
	});
	appendLaterTurns(manager);
	const flushed: Promise<void>[] = [];
	session.subscribe((event) => {
		if (event.type === "compaction_end" && event.result) flushed.push(session.prompt("Typed during compaction"));
	});

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(released, "the handoff to end");
	await Promise.all(flushed);
	await session.waitForIdle();

	assert.equal(flushed.length, 1, "Pi's compaction must end");
	assert.deepEqual(notifications, []);
	assert.equal(unusedReplies(), 0, "the queued prompt must reach the model");
	assert.match(JSON.stringify(manager.buildSessionContext()), /Queued prompt done\./);
});

// Phase 2: the handoff turn starts while `write` is active and runs after it is gone.
test("a manual compaction falls back to Pi's built-in compaction when write becomes inactive during the handoff turn", async (t) => {
	const { manager, session, notifications, coordination, released, reasons, summaryPrompts, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			fauxAssistantMessage("I cannot write the handoff document without a write tool."),
			fauxAssistantMessage("Next task done."),
		],
		configure: (pi) => {
			pi.on("before_agent_start", (event) => {
				if (event.prompt.startsWith(handoffPromptStart)) pi.setActiveTools(["read"]);
			});
		},
	});
	appendLaterTurns(manager);

	await assert.rejects(session.compact("Keep the API stable"), /Compaction cancelled/);
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(unusedReplies(), 1, "the handoff turn must run once");
	assert.deepEqual(reasons, ["manual", "manual"], "the handoff's cancelled request, then Pi's own");
	assertCompactedByPi(manager, notifications);
	assert.match(summaryPrompts.join("\n"), /Additional focus: Keep the API stable/);
	await assertNoOperationLeft(session, manager, notifications);
});

test("a model that still calls write after it became inactive does not make the fallback fail", async (t) => {
	const { manager, session, notifications, coordination, released, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			(context) => fauxAssistantMessage(fauxToolCall("write", { path: handoffPathOf(context), content: handoffDocument() }), { stopReason: "toolUse" }),
			fauxAssistantMessage("The write tool is not available."),
			fauxAssistantMessage("Next task done."),
		],
		configure: (pi) => {
			pi.on("before_agent_start", (event) => {
				if (event.prompt.startsWith(handoffPromptStart)) pi.setActiveTools(["read"]);
			});
		},
	});
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(released, "the handoff to end");

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(unusedReplies(), 1, "the handoff turn must run");
	assert.match(JSON.stringify(manager.getEntries()), /Tool write not found/);
	assertCompactedByPi(manager, notifications);
	await assertNoOperationLeft(session, manager, notifications);
});

// Phase 3: the document is written, then `write` goes inactive. The handoff has what it needs and completes.
test("a handoff completes when write becomes inactive after the document is written", async (t) => {
	let handoffPath: string | undefined;
	let resolveContinuation: (() => void) | undefined;
	const continuation = new Promise<void>((resolve) => { resolveContinuation = resolve; });
	const { manager, session, notifications, coordination, released, reasons, unusedReplies } = await handoffSession(t, {
		agentReplies: [
			(context) => {
				handoffPath = handoffPathOf(context);
				return fauxAssistantMessage(fauxToolCall("write", { path: handoffPath, content: handoffDocument() }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Handoff complete."),
			(context) => {
				assert.equal(messageText(context.messages.at(-1)?.content), `Read and follow ${handoffPath}`);
				resolveContinuation?.();
				return fauxAssistantMessage("Task resumed.");
			},
		],
		configure: (pi) => {
			pi.on("tool_result", (event) => {
				if (event.toolName === "write") pi.setActiveTools(["read"]);
			});
		},
	});
	t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(continuation, "the continuation prompt");
	await within(released, "the handoff to end");
	await session.waitForIdle();

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.ok(handoffPath);
	assert.match(readFileSync(handoffPath, "utf8"), /^## Goal and constraints/m);
	assert.deepEqual(reasons, ["manual", "manual"], "the handoff's cancelled request, then its replacement");
	const [entry, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(entry?.fromHook, "the replacement compaction comes from the handoff extension");
	assert.match(entry?.summary ?? "", /externalized/);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
	assert.deepEqual(notifications, []);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(handoffEntries(manager).flatMap((e) => e.type === "custom" ? [e.customType] : []), ["handoff-compaction-boundary"]);
});

// When Pi's own compaction fails, Powerline must not deliver what it held as if the compaction had worked.
test("Powerline blocks held input when the fallback compaction fails", async (t) => {
	let resolveHandoff: ((message: ReturnType<typeof fauxAssistantMessage>) => void) | undefined;
	let resolveHandoffStarted: (() => void) | undefined;
	const handoffStarted = new Promise<void>((resolve) => { resolveHandoffStarted = resolve; });
	const pendingHandoff = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { resolveHandoff = resolve; });
	const deliveredPrompts: string[] = [];

	const { root, manager, session, notifications, released, coordination } = await handoffSession(t, {
		extensions: [powerlineExtension],
		summaryError: "summary provider down",
		agentReplies: [
			() => {
				resolveHandoffStarted?.();
				return pendingHandoff;
			},
			(context) => {
				deliveredPrompts.push(messageText(context.messages.at(-1)?.content));
				return fauxAssistantMessage("The held prompt must not run.");
			},
		],
		configure: (pi) => {
			pi.on("before_agent_start", (event) => {
				if (event.prompt.startsWith(handoffPromptStart)) pi.setActiveTools(["read"]);
			});
		},
	});
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(handoffStarted, "the handoff turn");
	await session.prompt("FIFO ONE");
	assert.ok(resolveHandoff);
	resolveHandoff(fauxAssistantMessage("I cannot write the handoff document without a write tool."));
	await within(released, "the handoff to end");

	const inbox = readFileSync(join(root, "agent", "powerline-footer", "inbox.jsonl"), "utf8")
		.trim().split("\n").map((line) => JSON.parse(line) as { text: string; status: string });
	assert.deepEqual(inbox.filter((item) => item.text === "FIFO ONE").map((item) => item.status), ["blocked"]);
	assert.deepEqual(coordination, ["hold", "acknowledged", "failure"]);
	assert.deepEqual(deliveredPrompts, []);
	assert.deepEqual(compactionEntries(manager), []);
	assert.equal(notifications.filter((message) => message.includes("Pi's built-in compaction failed: Summarization failed: summary provider down")).length, 1);
});

// Powerline holds input for the whole orchestration. A fallback must hand the held prompts back after Pi compacts.
test("Powerline delivers held input after the fallback compaction when write becomes inactive during the handoff turn", async (t) => {
	let resolveHandoff: ((message: ReturnType<typeof fauxAssistantMessage>) => void) | undefined;
	let resolveHandoffStarted: (() => void) | undefined;
	let resolveFifoDelivered: (() => void) | undefined;
	const handoffStarted = new Promise<void>((resolve) => { resolveHandoffStarted = resolve; });
	const fifoDelivered = new Promise<void>((resolve) => { resolveFifoDelivered = resolve; });
	const pendingHandoff = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { resolveHandoff = resolve; });
	const deliveredPrompts: string[] = [];
	const compactionsWhenDelivered: number[] = [];
	let manager: SessionManager | undefined;
	const deliver = (reply: string, last = false): FauxResponseStep => (context) => {
		deliveredPrompts.push(messageText(context.messages.at(-1)?.content));
		compactionsWhenDelivered.push(manager ? compactionEntries(manager).length : -1);
		if (last) resolveFifoDelivered?.();
		return fauxAssistantMessage(reply);
	};

	const harness = await handoffSession(t, {
		extensions: [powerlineExtension],
		agentReplies: [
			() => {
				resolveHandoffStarted?.();
				return pendingHandoff;
			},
			deliver("First queued prompt complete."),
			deliver("Second queued prompt complete.", true),
		],
		configure: (pi) => {
			pi.on("before_agent_start", (event) => {
				if (event.prompt.startsWith(handoffPromptStart)) pi.setActiveTools(["read"]);
			});
		},
	});
	const { session, notifications, released, coordination } = harness;
	manager = harness.manager;
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await within(handoffStarted, "the handoff turn");
	await session.prompt("FIFO ONE");
	await session.prompt("FIFO TWO");
	assert.deepEqual(deliveredPrompts, [], "Powerline must hold the prompts while the handoff turn runs");

	assert.ok(resolveHandoff);
	resolveHandoff(fauxAssistantMessage("I cannot write the handoff document without a write tool."));
	await within(released, "the handoff to end");
	await within(fifoDelivered, "the held prompts");
	await session.waitForIdle();

	assert.deepEqual(session.getActiveToolNames(), ["read"], "write must be the tool that was lost");
	assert.deepEqual(deliveredPrompts, ["FIFO ONE", "FIFO TWO"]);
	assert.deepEqual(compactionsWhenDelivered, [1, 1], "the held prompts arrive after Pi's compaction");
	assert.deepEqual(coordination, ["hold", "acknowledged", "release"]);
	// Powerline reports what it queues and sends. The handoff reports nothing.
	assertCompactedByPi(manager, notifications.filter((message) => !/^(?:Queued for after compaction|Sent queued item) /.test(message)));
});
