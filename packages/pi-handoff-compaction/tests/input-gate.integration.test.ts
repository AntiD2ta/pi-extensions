import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
	type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";

import handoffCompaction from "../index.ts";
import { requiredHandoffHeadings } from "../handoff-headings.ts";
import powerlineFooter from "../../pi-powerline-footer/index.ts";

const handoffExtension: ExtensionFactory = handoffCompaction;
const powerlineExtension: ExtensionFactory = powerlineFooter;

function handoffDocument() {
	return requiredHandoffHeadings.map((heading) => `## ${heading}\n\ncontent`).join("\n\n");
}

const reloadFailure = "Handoff compaction failed before context replacement: the session was reloaded. The conversation was not compacted.";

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

for (const [mode, source] of [
	["tui", "interactive"],
	["rpc", "rpc"],
	["json", "rpc"],
	["print", "interactive"],
] as const) {
	test(`handoff compacts successfully and blocks ordinary ${mode} input through Pi's pipeline`, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-handoff-input-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const previousHome = process.env.HOME;
		process.env.HOME = root;
		t.after(() => {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			rmSync(root, { recursive: true, force: true });
		});

		const faux = fauxProvider({
			provider: `pi-handoff-input-${mode}`,
			models: [{ id: "test-model" }],
		});
		let handoffPath: string | undefined;
		let resolveHandoff: ((message: ReturnType<typeof fauxAssistantMessage>) => void) | undefined;
		let resolveHandoffStarted: (() => void) | undefined;
		let resolveContinuationStarted: (() => void) | undefined;
		let resolveSettlementHeld: (() => void) | undefined;
		let releaseSettlement: (() => void) | undefined;
		let holdNextSettlement = false;
		const handoffStarted = new Promise<void>((resolve) => { resolveHandoffStarted = resolve; });
		const continuationStarted = new Promise<void>((resolve) => { resolveContinuationStarted = resolve; });
		const settlementHeld = new Promise<void>((resolve) => { resolveSettlementHeld = resolve; });
		const settlementRelease = new Promise<void>((resolve) => { releaseSettlement = resolve; });
		let promptAfterReload: string | undefined;
		const pendingHandoff = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { resolveHandoff = resolve; });
		faux.setResponses([
			(context) => {
				const path = messageText(context.messages.at(-1)?.content).match(/## Handoff path\n\n(.+)/)?.[1];
				assert.ok(path);
				handoffPath = path;
				resolveHandoffStarted?.();
				return pendingHandoff;
			},
			fauxAssistantMessage("Handoff complete."),
			(context) => {
				assert.ok(messageText(context.messages.at(-1)?.content).startsWith("Read and follow "));
				resolveContinuationStarted?.();
				return fauxAssistantMessage("Continuation complete.");
			},
			// The second handoff turn ends without a write. The test holds its settlement and reloads there.
			fauxAssistantMessage("Second handoff turn ended."),
			(context) => {
				promptAfterReload = messageText(context.messages.at(-1)?.content);
				return fauxAssistantMessage("Prompt after reload handled.");
			},
		]);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } }, { projectTrusted: false });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-store.json"),
			refreshOnCreate: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			extensionFactories: [
				(pi) => {
					pi.registerProvider(faux.provider);
					// Registered before the handoff extension, so its handler runs first.
					pi.on("agent_settled", async () => {
						if (!holdNextSettlement) return;
						holdNextSettlement = false;
						resolveSettlementHeld?.();
						await settlementRelease;
					});
				},
				handoffExtension,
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
		manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader,
			settingsManager,
			sessionManager: manager,
			tools: ["write"],
		});
		t.after(() => session.dispose());

		// What the user sees: notifications in tui and rpc, stderr lines in json and print.
		const shown: Array<{ message: string; type?: string }> = [];
		const uiContext = {
			notify(message: string, type?: string) { shown.push({ message, type }); },
		} as unknown as ExtensionUIContext;
		if (mode === "json" || mode === "print") {
			const originalError = console.error;
			console.error = (line: unknown) => { shown.push({ message: String(line), type: "error" }); };
			t.after(() => { console.error = originalError; });
		}
		await session.bindExtensions({
			mode,
			...(mode === "tui" || mode === "rpc" ? { uiContext } : {}),
		});
		await assert.rejects(session.compact(), /Compaction cancelled/);
		await handoffStarted;

		await session.prompt("Do not enter the handoff turn.", { source });
		assert.equal(
			session.messages.some((message) => message.role === "user" && message.content === "Do not enter the handoff turn."),
			false,
		);
		const message = "Handoff compaction is in progress. Wait for the continuation prompt to finish.";
		assert.deepEqual(shown, [{ message, type: "error" }]);

		assert.ok(resolveHandoff);
		assert.ok(handoffPath);
		let resolveCompaction: (() => void) | undefined;
		const compacted = new Promise<void>((resolve) => { resolveCompaction = resolve; });
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "compaction_end" && !event.aborted) resolveCompaction?.();
		});
		resolveHandoff(fauxAssistantMessage(
			fauxToolCall("write", { path: handoffPath, content: handoffDocument() }),
			{ stopReason: "toolUse" },
		));
		await compacted;
		unsubscribe();
		await continuationStarted;
		await session.waitForIdle();
		assert.match(readFileSync(handoffPath, "utf8"), /^## Goal and constraints/m);
		const compactedContext = JSON.stringify(manager.buildSessionContext());
		assert.ok(compactedContext.includes(`Read and follow ${handoffPath}`));
		assert.doesNotMatch(compactedContext, /Earlier request/);
		rmSync(handoffPath, { force: true });

		// Reload while the second handoff is pending. Pi 1.5.1 and later refuse to reload while a response runs, but it
		// has ended when `agent_settled` handlers run, which is where Pi's docs reload from. Hold one there and reload.
		holdNextSettlement = true;
		await assert.rejects(session.compact(), /Compaction cancelled/);
		await settlementHeld;
		await session.reload();
		const assertShown = () => assert.deepEqual(shown, [{ message, type: "error" }, { message: reloadFailure, type: "error" }]);
		assertShown();

		// Pi defers prompts until its `agent_settled` handlers finish, so let the held one finish first.
		const settled = new Promise<void>((resolve) => {
			const unsubscribe = session.subscribe((event) => {
				if (event.type !== "agent_settled") return;
				unsubscribe();
				resolve();
			});
		});
		releaseSettlement?.();
		await settled;
		await session.prompt("Prompt after reload", { source });
		assert.equal(promptAfterReload, "Prompt after reload");
		assert.equal(messageText(session.messages.at(-1)?.content), "Prompt after reload handled.");
		assertShown();
	});
}

// The case above reloads once the handoff turn's response has ended, the last point Pi 1.5.1 and later allow. Before
// 1.5.1 a reload also ran while the response was still streaming ("SDK and RPC reloads replacing extensions while a
// response was running", fixed in #9222), which this case covers. Later releases refuse the reload, so there is
// nothing to report and the case is skipped.
for (const mode of ["tui", "print"] as const) {
	test(`reloading while the handoff turn is still responding reports the failure in ${mode} mode`, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-handoff-reload-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		t.after(() => rmSync(root, { recursive: true, force: true }));

		const faux = fauxProvider({ provider: `pi-handoff-reload-${mode}`, models: [{ id: "test-model" }] });
		let resolveHandoffStarted: (() => void) | undefined;
		const handoffStarted = new Promise<void>((resolve) => { resolveHandoffStarted = resolve; });
		faux.setResponses([
			() => {
				resolveHandoffStarted?.();
				return new Promise(() => {});
			},
		]);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-store.json"),
			refreshOnCreate: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			extensionFactories: [(pi) => { pi.registerProvider(faux.provider); }, handoffExtension],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await resourceLoader.reload();

		const manager = SessionManager.inMemory(root);
		manager.appendMessage({ role: "user", content: "Earlier request", timestamp: Date.now() });
		manager.appendMessage(fauxAssistantMessage("Earlier response"));
		manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			model: faux.getModel(),
			modelRuntime,
			resourceLoader,
			settingsManager,
			sessionManager: manager,
			tools: ["write"],
		});
		t.after(() => session.dispose());

		const shown: Array<{ message: string; type?: string }> = [];
		const uiContext = {
			notify(message: string, type?: string) { shown.push({ message, type }); },
		} as unknown as ExtensionUIContext;
		if (mode === "print") {
			const originalError = console.error;
			console.error = (line: unknown) => { shown.push({ message: String(line), type: "error" }); };
			t.after(() => { console.error = originalError; });
		}
		await session.bindExtensions({ mode, ...(mode === "tui" ? { uiContext } : {}) });
		await assert.rejects(session.compact(), /Compaction cancelled/);
		await handoffStarted;

		const reloaded = await session.reload().then(() => true, (error: unknown) => {
			assert.match(String(error), /Wait for the current response to finish before reloading\./);
			return false;
		});
		if (!reloaded) {
			t.skip("Pi 1.5.1 and later refuse to reload while a response is running");
			return;
		}
		assert.deepEqual(shown, [{ message: reloadFailure, type: "error" }]);
	});
}

for (const [trigger, rejectHandoff, overflowAfterWrite] of [["overflow", false, false], ["threshold", false, false], ["overflow", true, false], ["overflow", false, true], ["native threshold", false, false]] as const) {
	test(`automatic ${trigger} ${rejectHandoff ? "preserves context when handoff is rejected" : overflowAfterWrite ? "resumes after a successful write followed by overflow" : "completes a verified handoff and resumes the task"}`, async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-handoff-overflow-"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const previousHome = process.env.HOME;
		process.env.HOME = root;
		t.after(() => {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			rmSync(root, { recursive: true, force: true });
		});
		let handoffPath: string | undefined;
		t.after(() => { if (handoffPath) rmSync(handoffPath, { force: true }); });

		const faux = fauxProvider({ provider: `pi-handoff-${trigger}`, models: [{ id: "test-model", contextWindow: 10_000 }] });
		let resolveContinuation: (() => void) | undefined;
		const continuation = new Promise<void>((resolve) => { resolveContinuation = resolve; });
		faux.setResponses([
			trigger === "overflow"
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" })
				: trigger === "native threshold"
					? fauxAssistantMessage(fauxToolCall("write", { path: join(root, "preflight.txt"), content: "x".repeat(28_000) }), { stopReason: "toolUse" })
					: fauxAssistantMessage("threshold-token ".repeat(3_000)),
			...(trigger === "native threshold" ? [fauxAssistantMessage("Original run settled.")] : []),
			(context) => {
				handoffPath = messageText(context.messages.at(-1)?.content).match(/## Handoff path\n\n(.+)/)?.[1];
				assert.ok(handoffPath);
				if (rejectHandoff) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" });
				return fauxAssistantMessage(fauxToolCall("write", {
					path: handoffPath,
					content: handoffDocument().replace("## Initial prompt\n\ncontent", "## Initial prompt\n\nOriginal task\n\n## Preflight\n\nInspect the checkout."),
				}), { stopReason: "toolUse" });
			},
			overflowAfterWrite
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "context length exceeded" })
				: fauxAssistantMessage("Handoff complete."),
			(context) => {
				assert.equal(messageText(context.messages.at(-1)?.content), `Read and follow ${handoffPath}`);
				resolveContinuation?.();
				return fauxAssistantMessage("Task resumed.");
			},
		]);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, reserveTokens: trigger === "native threshold" ? 3_000 : 1_000, keepRecentTokens: 1 }, retry: { enabled: false } }, { projectTrusted: false });
		const nativeTriggers: Array<{ reason: string; idle: boolean; tokens: number | null | undefined }> = [];
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-store.json"),
			refreshOnCreate: false,
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager,
			extensionFactories: [(pi) => {
				pi.registerProvider(faux.provider);
				pi.on("session_before_compact", (event, ctx) => {
					if (trigger === "native threshold" && !handoffPath) {
						nativeTriggers.push({ reason: event.reason, idle: ctx.isIdle(), tokens: ctx.getContextUsage()?.tokens });
					}
				});
			}, handoffExtension],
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
			tools: ["write"],
		});
		t.after(() => session.dispose());
		const notifications: string[] = [];
		let resolveFailure: (() => void) | undefined;
		const failure = new Promise<void>((resolve) => { resolveFailure = resolve; });
		await session.bindExtensions({
			mode: "tui",
			onError: (error) => { notifications.push(JSON.stringify(error)); },
			uiContext: { notify(message: string) { notifications.push(message); resolveFailure?.(); } } as unknown as ExtensionUIContext,
		});
		await session.prompt("Original task");
		await Promise.race([
			rejectHandoff ? failure : continuation,
			new Promise((_, reject) => setTimeout(() => reject(new Error(`${trigger} handoff did not resume: ${notifications.join("; ")}`)), 2_000)),
		]);
		await session.waitForIdle();

		if (rejectHandoff) {
			assert.equal(manager.getEntries().some((entry) => entry.type === "compaction"), false);
			assert.match(JSON.stringify(manager.buildSessionContext()), /Earlier request/);
			assert.match(JSON.stringify(manager.buildSessionContext()), /Original task/);
			assert.deepEqual(notifications, ["Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted."]);
			assert.equal(faux.state.callCount, 2);
			return;
		}
		assert.ok(handoffPath, `${trigger} should start handoff generation`);
		assert.ok(manager.getEntries().some((entry) => entry.type === "compaction" && entry.fromHook));
		assert.deepEqual(notifications, []);
		assert.equal(faux.state.callCount, trigger === "native threshold" ? 5 : 4);
		if (trigger === "native threshold") {
			assert.ok(nativeTriggers.length > 0);
			assert.equal(nativeTriggers[0].reason, "threshold");
			assert.equal(nativeTriggers[0].idle, false);
			assert.ok(nativeTriggers[0].tokens != null && nativeTriggers[0].tokens >= 7_000 && nativeTriggers[0].tokens < 9_000);
		}
		assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
		assert.doesNotMatch(JSON.stringify(manager.buildSessionContext()), /context length exceeded/);
	});
}

test("Powerline persists acknowledged handoff input and delivers it FIFO after continuation", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-handoff-powerline-input-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const previousHome = process.env.HOME;
	process.env.HOME = root;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(root, { recursive: true, force: true });
	});

	const faux = fauxProvider({
		provider: "pi-handoff-powerline-input",
		models: [{ id: "test-model" }],
	});
	let handoffPath: string | undefined;
	let resolveHandoff: ((message: ReturnType<typeof fauxAssistantMessage>) => void) | undefined;
	let resolveHandoffStarted: (() => void) | undefined;
	let resolveContinuationStarted: (() => void) | undefined;
	let resolveFifoDelivered: (() => void) | undefined;
	const handoffStarted = new Promise<void>((resolve) => { resolveHandoffStarted = resolve; });
	const continuationStarted = new Promise<void>((resolve) => { resolveContinuationStarted = resolve; });
	const fifoDelivered = new Promise<void>((resolve) => { resolveFifoDelivered = resolve; });
	const pendingHandoff = new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => { resolveHandoff = resolve; });
	const deliveredPrompts: string[] = [];
	faux.setResponses([
		(context) => {
			const path = messageText(context.messages.at(-1)?.content).match(/## Handoff path\n\n(.+)/)?.[1];
			assert.ok(path);
			handoffPath = path;
			resolveHandoffStarted?.();
			return pendingHandoff;
		},
		fauxAssistantMessage("Handoff complete."),
		(context) => {
			const prompt = messageText(context.messages.at(-1)?.content);
			assert.ok(prompt.startsWith("Read and follow "));
			deliveredPrompts.push(prompt);
			resolveContinuationStarted?.();
			return fauxAssistantMessage("Continuation complete.");
		},
		(context) => {
			deliveredPrompts.push(messageText(context.messages.at(-1)?.content));
			return fauxAssistantMessage("First queued prompt complete.");
		},
		(context) => {
			deliveredPrompts.push(messageText(context.messages.at(-1)?.content));
			resolveFifoDelivered?.();
			return fauxAssistantMessage("Second queued prompt complete.");
		},
	]);

	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } }, { projectTrusted: false });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-store.json"),
		refreshOnCreate: false,
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager,
		extensionFactories: [
			(pi) => { pi.registerProvider(faux.provider); },
			handoffExtension,
			powerlineExtension,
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
	manager.appendMessage({ role: "user", content: "Latest request", timestamp: Date.now() });
	const { session } = await createAgentSession({
		cwd: root,
		agentDir,
		model: faux.getModel(),
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: manager,
		tools: ["write"],
	});
	t.after(() => session.dispose());
	await session.bindExtensions({ mode: "print" });

	await assert.rejects(session.compact(), /Compaction cancelled/);
	await handoffStarted;
	await session.prompt("FIFO ONE", { source: "rpc" });
	await session.prompt("FIFO TWO", { source: "rpc" });

	const inboxPath = join(agentDir, "powerline-footer", "inbox.jsonl");
	const persistedBeforeRelease = existsSync(inboxPath) ? readFileSync(inboxPath, "utf8") : "";

	assert.ok(resolveHandoff);
	assert.ok(handoffPath);
	resolveHandoff(fauxAssistantMessage(
		fauxToolCall("write", { path: handoffPath, content: handoffDocument() }),
		{ stopReason: "toolUse" },
	));
	await continuationStarted;
	await session.waitForIdle();

	assert.ok(persistedBeforeRelease, "Powerline should persist input after acknowledging the handoff hold");
	const queued = persistedBeforeRelease.trim().split("\n").map((line) => JSON.parse(line) as {
		text: string;
		intent: string;
		status: string;
	});
	assert.deepEqual(queued.map(({ text, intent, status }) => ({ text, intent, status })), [
		{ text: "FIFO ONE", intent: "post-compact", status: "queued" },
		{ text: "FIFO TWO", intent: "post-compact", status: "queued" },
	]);

	await Promise.race([
		fifoDelivered,
		new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for FIFO delivery")), 2_000)),
	]);
	await session.waitForIdle();
	assert.deepEqual(deliveredPrompts.slice(1), ["FIFO ONE", "FIFO TWO"]);
	rmSync(handoffPath, { force: true });
});
