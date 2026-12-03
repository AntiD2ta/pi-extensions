import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import handoffCompaction from "../index.ts";

// Requests made while Pi compacts are summarization requests. Answer them with the summary and keep the
// scripted replies for the agent's own turns. Pi makes one or two of them depending on where it cuts.
function scriptedResponses(agentReplies: FauxResponseStep[], isCompacting: () => boolean) {
	const pending = [...agentReplies];
	const respond: FauxResponseStep = (context, options, state, model) => {
		if (isCompacting()) return fauxAssistantMessage("Built-in summary.");
		const reply = pending.shift();
		assert.ok(reply, "the agent made more requests than the test scripted");
		return typeof reply === "function" ? reply(context, options, state, model) : reply;
	};
	return {
		responses: Array.from({ length: agentReplies.length + 4 }, () => respond),
		unusedReplies: () => pending.length,
	};
}

// A session whose only active tool is `read`, like a subagent launched with `--tools read,grep,find,ls`.
// The faux model has a 10,000-token window, so the extension's own automatic trigger fires at 9,000 tokens.
// Without `reserveTokens`, Pi's automatic compaction is off.
async function readOnlySession(t: TestContext, options: { agentReplies: FauxResponseStep[]; reserveTokens?: number }) {
	const root = mkdtempSync(join(tmpdir(), "pi-handoff-readonly-"));
	const previousHome = process.env.HOME;
	process.env.HOME = root;
	t.after(() => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });

	let compacting = false;
	const reasons: string[] = [];
	const turnEndTokens: Array<number | null> = [];
	const script = scriptedResponses(options.agentReplies, () => compacting);
	const faux = fauxProvider({ provider: "pi-handoff-readonly", models: [{ id: "test-model", contextWindow: 10_000 }] });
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
				pi.on("turn_end", (_event, ctx) => { turnEndTokens.push(ctx.getContextUsage()?.tokens ?? null); });
			},
			handoffCompaction,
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
		tools: ["read"],
	});
	t.after(() => session.dispose());
	assert.deepEqual(session.getActiveToolNames(), ["read"]);

	const notifications: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		onError: (error) => { notifications.push(JSON.stringify(error)); },
		uiContext: { notify(message: string) { notifications.push(message); } } as unknown as ExtensionUIContext,
	});
	return { root, manager, session, notifications, reasons, turnEndTokens, unusedReplies: script.unusedReplies };
}

// About 9,500 tokens once read, enough to pass the extension's own 9,000-token trigger. The estimate includes
// Pi's system prompt, which changes between releases: Pi 1.5.0 shortened it by about 770 tokens.
function writeLargeFile(root: string) {
	const path = join(root, "large.txt");
	writeFileSync(path, Array.from({ length: 320 }, (_, index) => `line ${index} ${"y".repeat(100)}`).join("\n"));
	return path;
}

function compactionEntries(manager: SessionManager) {
	return manager.getEntries().flatMap((entry) => entry.type === "compaction" ? [entry] : []);
}

function handoffEntries(manager: SessionManager) {
	return manager.getEntries().filter((entry) => (
		entry.type === "custom" && entry.customType.startsWith("handoff-compaction-")
	));
}

// Pi compacted once with its own summary, and the handoff extension left no trace.
function assertCompactedByPi(manager: SessionManager, notifications: string[]) {
	const [entry, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.match(entry?.summary ?? "", /Built-in summary\./);
	assert.ok(!entry?.fromHook, "the summary must come from Pi, not from the handoff extension");
	assert.deepEqual(handoffEntries(manager), []);
	assert.deepEqual(notifications, []);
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
	let largeFile = "";
	const { root, manager, session, notifications, reasons, turnEndTokens, unusedReplies } = await readOnlySession(t, {
		agentReplies: [
			() => fauxAssistantMessage(fauxToolCall("read", { path: largeFile }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Task resumed."),
		],
		reserveTokens: 3_000,
	});
	largeFile = writeLargeFile(root);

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
	let largeFile = "";
	const { root, manager, session, notifications, reasons, turnEndTokens, unusedReplies } = await readOnlySession(t, {
		agentReplies: [
			() => fauxAssistantMessage(fauxToolCall("read", { path: largeFile }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Task done."),
		],
	});
	largeFile = writeLargeFile(root);

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.ok((turnEndTokens[0] ?? 0) >= 9_000, `the extension's own trigger must be crossed, saw ${turnEndTokens[0]}`);
	assert.equal(unusedReplies(), 0, "the run must finish");
	assert.deepEqual(reasons, []);
	assert.deepEqual(compactionEntries(manager), []);
	assert.deepEqual(handoffEntries(manager), []);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task done\./);
});
