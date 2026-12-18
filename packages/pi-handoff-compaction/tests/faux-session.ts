import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory, type FauxResponseStep } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import handoffCompaction from "../index.ts";
import { requiredHandoffHeadings } from "../handoff-headings.ts";

export function handoffDocument() {
	return requiredHandoffHeadings.map((heading) => `## ${heading}\n\ncontent`).join("\n\n");
}

export function messageText(content: unknown) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => (
			typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string"
		))
		.map((part) => part.text)
		.join("\n");
}

type Transcript = { messages: ReadonlyArray<{ role: string; content: unknown }> };

// The path a handoff prompt tells the agent to write to, if `content` is a handoff prompt.
export function handoffPathInPrompt(content: unknown) {
	return messageText(content).match(/## Handoff path\n\n(.+)/)?.[1];
}

// The handoff path in the latest handoff prompt of the transcript.
function handoffPathIn(context: Transcript) {
	return [...context.messages].reverse().flatMap((message) => message.role === "user" ? handoffPathInPrompt(message.content) ?? [] : [])[0];
}

// The agent's reply to a handoff prompt: write the handoff document to the path the prompt names.
export const writeHandoff: FauxResponseFactory = (context) => {
	const path = handoffPathIn(context);
	assert.ok(path, "the handoff prompt must be in the context");
	return fauxAssistantMessage(fauxToolCall("write", { path, content: handoffDocument() }), { stopReason: "toolUse" });
};

// What the model is asked to answer, as the test reads it.
function requestLabel(context: Transcript) {
	const last = context.messages.at(-1);
	const text = messageText(last?.content);
	if (last?.role === "toolResult") return "tool result";
	if (handoffPathInPrompt(last?.content)) return "handoff prompt";
	return text.startsWith("Read and follow ") ? "continuation prompt" : text;
}

// Requests made while Pi compacts are summarization requests. Answer them with the summary and keep the
// scripted replies for the agent's own turns. Pi makes one or two of them depending on where it cuts.
function scriptedResponses(t: TestContext, agentReplies: FauxResponseStep[], isCompacting: () => boolean) {
	const pending = [...agentReplies];
	const requests: string[] = [];
	const cleanedUp = new Set<string>();
	const respond: FauxResponseStep = (context, options, state, model) => {
		if (isCompacting()) return fauxAssistantMessage("Built-in summary.");
		requests.push(requestLabel(context));
		const path = handoffPathIn(context);
		if (path && !cleanedUp.has(path)) {
			cleanedUp.add(path);
			t.after(() => rmSync(path, { force: true }));
		}
		const reply = pending.shift();
		assert.ok(reply, "the agent made more requests than the test scripted");
		return typeof reply === "function" ? reply(context, options, state, model) : reply;
	};
	return {
		responses: Array.from({ length: agentReplies.length + 4 }, () => respond),
		requests,
		unusedReplies: () => pending.length,
	};
}

export function within<T>(promise: Promise<T>, message: () => string) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message())), 2_000); });
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// The UI of a TUI or RPC client, as far as Powerline needs it: notifications are recorded and terminal surfaces ignore their calls.
export function clientUi(notifications: string[]) {
	const ignore = () => undefined;
	return {
		notify(message: string) { notifications.push(message); },
		setStatus: ignore,
		setWorkingMessage: ignore,
		setWidget: ignore,
		setFooter: ignore,
		setEditorComponent: ignore,
	} as unknown as ExtensionUIContext;
}

// Pi's own threshold is 7,000 tokens with this reserve, so one 28,000-character write crosses it without reaching the extension's 9,000.
export const reserveTokens = 3_000;
export const thresholdCrossingWrite = () => fauxAssistantMessage(
	fauxToolCall("write", { path: "original-task.txt", content: "x".repeat(28_000) }),
	{ stopReason: "toolUse" },
);

// A session with the handoff extension loaded and a faux model with a 10,000-token window.
// Pi's own threshold is at 7,000 tokens when `reserveTokens` is 3,000, and the extension's trigger is at 9,000.
// Without `reserveTokens`, Pi's automatic compaction is off.
export async function fauxSession(t: TestContext, options: {
	tools: string[];
	agentReplies: FauxResponseStep[];
	reserveTokens?: number;
	earlierRequest?: string;
	extensions?: ExtensionFactory[];
	// TUI and RPC clients provide a UI. Print and JSON sessions run without one, so anything the extension reports goes to stderr, which `notifications` records.
	mode?: ExtensionContext["mode"];
}) {
	const root = mkdtempSync(join(tmpdir(), "pi-handoff-faux-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	// Powerline reads its inbox from the agent directory, and an inherited `PI_CODING_AGENT_DIR` outranks `HOME`.
	const previousEnv = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
	process.env.HOME = root;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		for (const [name, value] of Object.entries(previousEnv)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	let compacting = false;
	const reasons: string[] = [];
	const turnEndTokens: Array<number | null> = [];
	const coordination: string[] = [];
	const endings: string[] = [];
	let handoffsWaited = 0;
	let wakeWaiter: () => void = () => {};
	const script = scriptedResponses(t, options.agentReplies, () => compacting);
	const faux = fauxProvider({ provider: "pi-handoff-faux", models: [{ id: "test-model", contextWindow: 10_000 }] });
	faux.setResponses(script.responses);
	const credentials = faux.provider.auth;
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
				pi.on("turn_end", (_event, ctx) => { turnEndTokens.push(ctx.getContextUsage()?.tokens ?? null); });
				pi.events?.on?.("pi-handoff-compaction:v1", (data) => {
					if (typeof data !== "object" || data === null || !("kind" in data) || typeof data.kind !== "string") return;
					coordination.push(data.kind);
					if (data.kind === "release" || data.kind === "failure") {
						endings.push(data.kind);
						wakeWaiter();
					}
				});
			},
			handoffCompaction,
			...(options.extensions ?? []),
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const manager = SessionManager.inMemory(root);
	manager.appendMessage({ role: "user", content: options.earlierRequest ?? "Earlier request", timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("Earlier response"));
	const { session } = await createAgentSession({
		cwd: root,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: manager,
		tools: options.tools,
	});
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), options.tools);

	const notifications: string[] = [];
	const mode = options.mode ?? "tui";
	const hasUi = mode === "tui" || mode === "rpc";
	if (!hasUi) {
		const originalError = console.error;
		console.error = (message: unknown) => { notifications.push(String(message)); };
		t.after(() => { console.error = originalError; });
	}
	await session.bindExtensions({
		mode,
		onError: (error) => { notifications.push(JSON.stringify(error)); },
		...(hasUi ? { uiContext: clientUi(notifications) } : {}),
	});
	return {
		root,
		manager,
		session,
		notifications,
		// Pi rejects a prompt for a model without credentials, and only logs the rejection. It checks the credentials its last refresh saw, so refresh them.
		setCredentials: async (available: boolean) => {
			faux.provider.auth = available ? credentials : {};
			await modelRuntime.refresh({ allowNetwork: false });
		},
		reasons,
		turnEndTokens,
		coordination,
		// Resolves with "release" once the next handoff's continuation run has started, or with "failure" if the handoff fails. Each call takes the next ending.
		handoffEnded: async () => {
			const ending = new Promise<void>((resolve) => { wakeWaiter = resolve; if (endings.length > handoffsWaited) resolve(); });
			await within(ending, () => `the handoff did not end: ${notifications.join("; ")}`);
			return endings[handoffsWaited++];
		},
		requests: script.requests,
		unusedReplies: script.unusedReplies,
	};
}

// Pi logs a prompt it rejected in the background, and the log is the only sign of it. Waiting on event loop turns and the real clock cannot be skipped by a fake one.
export async function untilPiLogsRejection(notifications: string[]) {
	const start = Date.now();
	while (notifications.length === 0 && Date.now() - start < 2_000) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(notifications.length, 1, "Pi logged the rejection");
	assert.match(notifications[0] ?? "", /"event":"send_user_message".*No API key found/);
}

export function compactionEntries(manager: SessionManager) {
	return manager.getEntries().flatMap((entry) => entry.type === "compaction" ? [entry] : []);
}

// The agent reads the file `writeLargeFile` creates. It is about 9,500 tokens once read, enough to pass the extension's own 9,000-token trigger.
// The estimate includes Pi's system prompt, which changes between releases: Pi 1.5.0 shortened it by about 770 tokens.
export const readLargeFile = () => fauxAssistantMessage(fauxToolCall("read", { path: "large.txt" }), { stopReason: "toolUse" });
export function writeLargeFile(root: string) {
	writeFileSync(join(root, "large.txt"), Array.from({ length: 320 }, (_, index) => `line ${index} ${"y".repeat(100)}`).join("\n"));
}

// Pi compacted once with its own summary, and the handoff extension reported nothing.
export function assertCompactedByPi(manager: SessionManager, notifications: string[]) {
	const [entry, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.match(entry?.summary ?? "", /Built-in summary\./);
	assert.ok(!entry?.fromHook, "the summary must come from Pi, not from the handoff extension");
	assert.deepEqual(notifications, []);
}
