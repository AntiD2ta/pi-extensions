import { lstatSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isWriteToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isContextOverflow } from "@earendil-works/pi-ai";

import { requiredHandoffHeadings } from "./handoff-headings.ts";
import { createHandoffPrompt } from "./handoff-prompt.ts";

const handoffBoundaryEntryType = "handoff-compaction-boundary";
const neutralCompactionSummary = "The prior task state was externalized. Follow the next user message.";
const coordinationChannel = "pi-handoff-compaction:v1";
// Pi starts a prompt in the background and only logs a rejection, such as missing credentials, so neither a throw nor an event reports it.
// A prompt whose run has not started after this wait counts as rejected. The wait outlasts the slow `input` hooks of other extensions, such as the MCP adapter's 30 second wait for its servers.
const promptStartWindowMs = 60_000;
// Pi's interactive reload clears the chat after the outgoing session shut down, which erases what that session showed, so the session that starts shows it again.
// A reload loads the extension again with fresh module state, so the notice waits in `globalThis`.
const reloadNoticeKey = Symbol.for("pi-handoff-compaction:reload-notice");
const reloadNotices = globalThis as typeof globalThis & { [reloadNoticeKey]?: { sessionId: string; message: string } };
type HandoffTrigger = "manual" | "threshold" | "overflow";
type HandoffOperation = {
	phase: "awaiting-cancellation" | "awaiting-handoff" | "awaiting-settlement" | "awaiting-builtin-start" | "awaiting-builtin-compaction" | "awaiting-replacement" | "awaiting-continuation" | "awaiting-continuation-start";
	// The reason of the compaction request whose cancellation the operation waits for.
	expectedCancellationReason: HandoffTrigger;
	automatic: boolean;
	// The user stopped the run. This says nothing about whether handoffs work.
	userAborted: boolean;
	orchestrationId: string;
	sessionId: string | undefined;
	handoffPath: string;
	initialPrompt: string;
	focus: string | undefined;
	writeSucceeded: boolean;
	writeFailed: boolean;
	handoffTurnAborted: boolean;
	powerlineCapturesInput: boolean;
	boundaryId?: string;
	continuationPrompt?: string;
};

// "Current state (verified 2026-12-02)" counts as "Current state". A following word or digit makes a different heading, so "Current statement" does not.
function isRequiredHeading(heading: string, required: string) {
	return heading.startsWith(required) && /^(?:\s*[^\p{L}\p{N}\s].*)?$/u.test(heading.slice(required.length));
}

function validHandoff(handoffPath: string) {
	try {
		if (!lstatSync(handoffPath).isFile()) return false;
		const content = readFileSync(handoffPath, "utf8").replaceAll("\r\n", "\n");
		let fence = "";
		const outsideFences = content.split("\n").map((line) => {
			const wasFenced = fence.length > 0;
			const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
			if (marker) {
				if (wasFenced) {
					if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = "";
				} else if (marker[1][0] !== "`" || !marker[2].includes("`")) {
					fence = marker[1];
				}
			}
			return wasFenced || fence ? " ".repeat(line.length) : line;
		}).join("\n");
		let nextHeading = 0;
		const sections = [...outsideFences.matchAll(/^## (.+)$/gm)].filter((match) => {
			const required = requiredHandoffHeadings[nextHeading];
			if (required === undefined || !isRequiredHeading(match[1], required)) return false;
			nextHeading++;
			return true;
		});
		return sections.length === requiredHandoffHeadings.length
			&& sections.every((match, index) => content.slice(match.index + match[0].length, sections[index + 1]?.index).replace(/^#{1,6} .+$/gm, "").trim().length > 0);
	} catch {
		return false;
	}
}

function needsAutomaticHandoff(ctx: ExtensionContext) {
	const usage = ctx.getContextUsage();
	const contextWindow = ctx.model?.contextWindow;
	if (usage?.tokens == null || !contextWindow || contextWindow < 0) return false;
	return usage.tokens >= Math.ceil(contextWindow * 0.9);
}

// A print or JSON run ends when its prompt returns, and an RPC client stops waiting at the first `agent_settled`. A handoff that interrupted the run would end the task there, so Pi compacts as it would without this extension.
function leavesCompactionToPi(ctx: ExtensionContext) {
	return ctx.mode === "rpc" || ctx.mode === "json" || ctx.mode === "print";
}

function sessionId(ctx: ExtensionContext): string | undefined {
	const id = ctx.sessionManager?.getSessionId?.();
	return typeof id === "string" && id.trim() ? id : undefined;
}

function initialPrompt(branchEntries: Array<{ type: string; message?: { role?: string; content?: unknown } }>) {
	const message = branchEntries.find((entry) => entry.type === "message" && entry.message?.role === "user")?.message;
	if (typeof message?.content === "string") return message.content;
	if (!Array.isArray(message?.content)) return "";
	return message.content
		.filter((part): part is { type: "text"; text: string } => (
			typeof part === "object" && part !== null && part.type === "text" && typeof part.text === "string"
		))
		.map((part) => part.text)
		.join("\n");
}

export default function handoffCompaction(pi: ExtensionAPI) {
	let operation: HandoffOperation | undefined;
	let automaticTriggerPending = false;
	let automaticHandoffAttempted = false;
	let automaticHandoffFailed = false;
	let automaticAttemptId = 0;
	// The continuation run is an ordinary run, so the operation ends when it starts. This is what is left to say that the run stopped.
	let continuationRun: { handoffPath: string; stopped: boolean } | undefined;
	// Fails the operation when the run of the prompt it sent does not start.
	let promptWatch: ReturnType<typeof setTimeout> | undefined;

	pi.events?.on?.(coordinationChannel, (event) => {
		if (typeof event !== "object" || event === null
			|| !("version" in event) || event.version !== 1
			|| !("kind" in event) || event.kind !== "acknowledged"
			|| !("capturesInput" in event) || event.capturesInput !== true
			|| !("sessionId" in event) || typeof event.sessionId !== "string"
			|| !("orchestrationId" in event) || typeof event.orchestrationId !== "string"
			|| operation?.sessionId !== event.sessionId
			|| operation.orchestrationId !== event.orchestrationId) return;
		operation.powerlineCapturesInput = true;
	});

	// `automatic` says whether an automatic trigger started the failed attempt. A failure before any operation exists passes it.
	function reportHandoffFailure(ctx: ExtensionContext, reason: string, automatic = operation?.automatic === true) {
		const failedOperation = operation;
		operation = undefined;
		// Once the context is replaced the handoff itself worked, so a later failure belongs to the continuation.
		const replaced = failedOperation?.phase === "awaiting-continuation" || failedOperation?.phase === "awaiting-continuation-start";
		if (automatic) {
			automaticHandoffAttempted = false;
			if (!replaced && !failedOperation?.userAborted) automaticHandoffFailed = true;
		}
		if (failedOperation?.sessionId) {
			pi.events?.emit(coordinationChannel, {
				version: 1,
				kind: "failure",
				sessionId: failedOperation.sessionId,
				orchestrationId: failedOperation.orchestrationId,
				reason,
			});
		}
		// Pi's settings decide whether it compacts, so the notice only says that the extension no longer tries.
		const fallback = automaticHandoffFailed ? " Automatic compaction is left to Pi until a handoff succeeds." : "";
		const message = replaced
			? continuationStoppedMessage(reason, failedOperation?.handoffPath)
			: `Handoff compaction failed before context replacement: ${reason}. The conversation was not compacted.${fallback}`;
		notifyFailure(ctx, reason, message);
		return message;
	}

	function continuationStoppedMessage(reason: string, handoffPath: string | undefined) {
		return `Handoff compaction succeeded, but the continuation stopped: ${reason}. To resume, ask the agent to read and follow ${handoffPath}.`;
	}

	function notifyFailure(ctx: ExtensionContext, reason: string, message: string) {
		pi.appendEntry("handoff-compaction-failure", { reason });
		showError(ctx, message);
	}

	function showError(ctx: ExtensionContext, message: string) {
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
	}

	// The operation has ended and Powerline has released its hold, so only the notice is left.
	function reportContinuationStopped(ctx: ExtensionContext, reason: string) {
		const run = continuationRun;
		continuationRun = undefined;
		if (!run) return;
		const message = continuationStoppedMessage(reason, run.handoffPath);
		notifyFailure(ctx, reason, message);
		return message;
	}

	function hasActiveWriteTool() {
		return pi.getActiveTools().includes("write");
	}

	// Without `write` there is no handoff, so Pi compacts in place of the request that was cancelled.
	// The cancelled compaction may still be unwinding and a new one would lose its abort controller to it, so start on the next macrotask.
	function fallBackToBuiltInCompaction(ctx: ExtensionContext, handoff: HandoffOperation) {
		handoff.phase = "awaiting-builtin-start";
		setTimeout(() => {
			if (operation !== handoff) return;
			handoff.phase = "awaiting-builtin-compaction";
			try {
				ctx.compact({
					customInstructions: handoff.focus,
					onComplete: () => {
						if (operation !== handoff) return;
						// The context is compacted, so the next automatic trigger is free to start.
						automaticHandoffAttempted = false;
						releaseOperation();
					},
					onError: (error) => {
						if (operation === handoff) reportHandoffFailure(ctx, `Pi's built-in compaction failed: ${error.message}`);
					},
				});
			} catch {
				reportHandoffFailure(ctx, "Pi's built-in compaction could not be started");
			}
		}, 0);
	}

	// Tells Powerline that the operation is over and clears it.
	function releaseOperation() {
		if (operation?.sessionId) {
			pi.events?.emit(coordinationChannel, {
				version: 1,
				kind: "release",
				sessionId: operation.sessionId,
				orchestrationId: operation.orchestrationId,
			});
		}
		operation = undefined;
	}

	// Pi's compaction takes the place of a handoff that will not start, so the trigger `turn_end` may have started is over.
	function dropTrigger() {
		if (!automaticTriggerPending) return;
		automaticTriggerPending = false;
		automaticHandoffAttempted = false;
	}

	pi.on("session_before_compact", (event, ctx) => {
		if (leavesCompactionToPi(ctx)) return;
		if (event.reason === "manual" && operation?.phase === "awaiting-replacement" && operation.boundaryId !== undefined) {
			return {
				compaction: {
					summary: neutralCompactionSummary,
					firstKeptEntryId: operation.boundaryId,
					tokensBefore: event.preparation.tokensBefore,
				},
			};
		}
		if (event.reason === "manual" && operation?.phase === "awaiting-builtin-compaction") return;
		if (operation !== undefined) return { cancel: true };
		if (event.reason !== "manual" && event.reason !== "threshold" && event.reason !== "overflow") return;
		// Without `write` there is no handoff, so Pi compacts.
		if (!hasActiveWriteTool()) {
			dropTrigger();
			return;
		}
		// A failed handoff leaves automatic compaction to Pi until one succeeds. A manual compaction still tries a handoff.
		if (event.reason !== "manual" && automaticHandoffFailed) return;
		if (event.reason !== "manual" && automaticHandoffAttempted) return { cancel: true };
		// Aborting the run would leave Pi's queued messages to run inside the handoff, so Pi compacts in place of one.
		// The 90 percent trigger has aborted the run already, and an extension can still queue a message before its compaction starts.
		if ((event.reason === "threshold" || automaticTriggerPending) && ctx.hasPendingMessages()) {
			dropTrigger();
			return;
		}
		const automatic = event.reason !== "manual" || automaticTriggerPending;
		automaticHandoffAttempted ||= automatic;
		automaticTriggerPending = false;
		// This handoff takes the continuation run over, and the abort that cuts it is the extension's own.
		continuationRun = undefined;

		operation = {
			phase: "awaiting-cancellation",
			expectedCancellationReason: event.reason,
			automatic,
			userAborted: false,
			orchestrationId: randomUUID(),
			sessionId: sessionId(ctx),
			handoffPath: join(tmpdir(), `pi-handoff-${randomUUID()}.md`),
			initialPrompt: initialPrompt(event.branchEntries),
			focus: event.customInstructions?.trim() || undefined,
			writeSucceeded: false,
			writeFailed: false,
			handoffTurnAborted: false,
			powerlineCapturesInput: false,
		};
		if (operation.sessionId) {
			pi.events?.emit(coordinationChannel, {
				version: 1,
				kind: "hold",
				sessionId: operation.sessionId,
				orchestrationId: operation.orchestrationId,
			});
		}
		return { cancel: true };
	});

	function startHandoff(ctx: ExtensionContext, handoff: HandoffOperation) {
		if (!hasActiveWriteTool()) {
			fallBackToBuiltInCompaction(ctx, handoff);
			return;
		}
		handoff.phase = "awaiting-settlement";
		sendPrompt(ctx, handoff, createHandoffPrompt(handoff), "the handoff turn could not be started");
	}

	// `pi.sendUserMessage` throws when the extension context is stale. Pi rejects a prompt later and only logs it, so the operation also fails when no run starts in time.
	function sendPrompt(ctx: ExtensionContext, handoff: HandoffOperation, prompt: string, failure: string) {
		promptWatch = setTimeout(() => {
			// The continuation's run ends its operation when it starts, which leaves nothing to fail.
			if (operation === handoff) reportHandoffFailure(ctx, failure);
		}, promptStartWindowMs);
		// The wait must not keep the process alive.
		promptWatch.unref();
		try {
			pi.sendUserMessage(prompt);
		} catch {
			reportHandoffFailure(ctx, failure);
		}
	}

	// Pi checks its threshold before each response and this operation cancels every check, so a run left going would grow to the window.
	// `ctx.compact()` aborts the run, waits for it to settle and requests a manual compaction. The operation cancels that request in place of the threshold one and starts the handoff from idle.
	// Callers run this inside Pi's own event and not from a timer, which would let the next request or a tool run before the abort lands.
	function interruptRun(ctx: ExtensionContext, handoff: HandoffOperation) {
		if (ctx.signal === undefined || ctx.signal.aborted) return;
		// A `before_agent_start` hook can remove `write` after the threshold was claimed. Without it there is no handoff, so the run goes on and Pi compacts later.
		if (!hasActiveWriteTool()) {
			automaticHandoffAttempted = false;
			releaseOperation();
			return;
		}
		handoff.expectedCancellationReason = "manual";
		handoff.phase = "awaiting-cancellation";
		// Pi also rejects the request this operation cancels, after the phase has moved on. Only a request that never reached its cancellation fails the handoff.
		const failed = () => {
			if (operation === handoff && handoff.phase === "awaiting-cancellation") reportHandoffFailure(ctx, "the automatic compaction could not be started");
		};
		try {
			ctx.compact({ onError: failed });
		} catch {
			failed();
		}
	}

	pi.on("session_compact_failed", (event, ctx) => {
		if (operation?.phase !== "awaiting-cancellation" || event.reason !== operation.expectedCancellationReason) return;
		if (!event.aborted) {
			reportHandoffFailure(ctx, "the original compaction was not aborted");
			return;
		}

		operation.phase = "awaiting-handoff";
		if (ctx.isIdle()) startHandoff(ctx, operation);
		else if (operation.expectedCancellationReason === "threshold") interruptRun(ctx, operation);
	});

	pi.on("agent_start", (_event, ctx) => {
		// The handoff turn started, so Pi did not reject its prompt.
		if (operation?.phase === "awaiting-settlement") clearTimeout(promptWatch);
		// The continuation is an ordinary run from here: Pi's threshold checks, the mid-run cut, the queue check and the 90 percent trigger apply to it. The operation that cancelled them ends.
		if (operation?.phase === "awaiting-continuation-start") {
			continuationRun = { handoffPath: operation.handoffPath, stopped: false };
			releaseOperation();
			return;
		}
		// No run existed when Pi cancelled a threshold crossed before the run's first request, so this is the earliest the run can be interrupted.
		if (operation?.phase === "awaiting-handoff" && operation.expectedCancellationReason === "threshold") interruptRun(ctx, operation);
	});

	pi.on("before_agent_start", (event) => {
		// Pi 1.2.0 and later also start runs from custom messages, which carry no prompt.
		if (operation?.phase !== "awaiting-continuation" || !("prompt" in event) || event.prompt !== operation.continuationPrompt) return;
		operation.phase = "awaiting-continuation-start";
	});

	pi.on("turn_end", (_event, ctx) => {
		if (operation !== undefined || automaticTriggerPending || leavesCompactionToPi(ctx)) return;
		if (!needsAutomaticHandoff(ctx)) {
			automaticHandoffAttempted = false;
			return;
		}
		// `ctx.compact()` aborts the running turn and only a handoff resumes it, so Pi's native threshold handles sessions without `write`.
		if (automaticHandoffAttempted || automaticHandoffFailed || !hasActiveWriteTool() || ctx.hasPendingMessages()) return;
		automaticTriggerPending = true;
		automaticHandoffAttempted = true;
		// The handoff this starts takes the continuation run over.
		continuationRun = undefined;
		const attemptId = ++automaticAttemptId;
		const failed = () => {
			if (!automaticTriggerPending || attemptId !== automaticAttemptId) return;
			automaticTriggerPending = false;
			reportHandoffFailure(ctx, "the automatic compaction could not be started", true);
		};
		try {
			ctx.compact({ onError: failed });
		} catch {
			failed();
		}
	});

	pi.on("tool_result", (event) => {
		if (operation?.phase !== "awaiting-settlement" || !isWriteToolResult(event)) return;
		if (event.isError || event.input.path !== operation.handoffPath) operation.writeFailed = true;
		else operation.writeSucceeded = true;
	});

	pi.on("input", (event, ctx) => {
		// The 90 percent trigger aborts the run before its compaction creates the operation, so the gate closes with the trigger.
		// Pi guards input while it compacts. The terminal UI submits its queued input when that ends, before this operation does.
		if ((operation === undefined && !automaticTriggerPending) || operation?.phase === "awaiting-builtin-compaction" || event.source === "extension") return { action: "continue" };
		if (operation?.powerlineCapturesInput
			&& !event.images?.length
			&& !event.text.trim().startsWith("/")) return { action: "continue" };
		const message = operation?.phase === "awaiting-builtin-start"
			? "Compaction is in progress. Wait for it to finish."
			: "Handoff compaction is in progress. Wait for the continuation prompt to finish.";
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
		return { action: "handled" };
	});

	pi.on("session_shutdown", (event, ctx) => {
		if (operation === undefined && continuationRun === undefined) return;
		const reason = {
			quit: "the session was shut down",
			reload: "the session was reloaded",
			new: "the session was replaced",
			resume: "the session was resumed",
			fork: "the session was forked",
		}[event.reason];
		// The session that follows starts with automatic handoffs on.
		automaticHandoffFailed = false;
		const message = operation ? reportHandoffFailure(ctx, reason, false) : reportContinuationStopped(ctx, reason);
		const id = sessionId(ctx);
		if (event.reason === "reload" && message && id) reloadNotices[reloadNoticeKey] = { sessionId: id, message };
	});

	pi.on("session_start", (event, ctx) => {
		const notice = reloadNotices[reloadNoticeKey];
		delete reloadNotices[reloadNoticeKey];
		if (event.reason === "reload" && notice && notice.sessionId === sessionId(ctx)) showError(ctx, notice.message);
	});

	pi.on("agent_end", (event, ctx) => {
		if (operation?.phase !== "awaiting-settlement" && continuationRun === undefined) return;
		const allowOverflow = operation?.phase === "awaiting-settlement" && operation.writeSucceeded;
		// The extension does not abort either run: a handoff that cuts the continuation run drops its watch first. Pi 1.0 reports an abort between two responses as an error, so the run's signal tells it apart.
		const userAborted = ctx.signal?.aborted === true || event.messages.some((message) => message.role === "assistant" && message.stopReason === "aborted");
		const aborted = userAborted || event.messages.some((message) => (
			message.role === "assistant" && message.stopReason === "error" && !(allowOverflow && isContextOverflow(message))
		));
		if (operation?.phase === "awaiting-settlement") {
			operation.handoffTurnAborted = aborted;
			operation.userAborted ||= userAborted;
		} else if (continuationRun) {
			continuationRun.stopped = aborted;
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		// Pi 1.1 and later report an abort here even when the last response stopped cleanly. Older Pi omits the flag.
		const aborted = "aborted" in event && event.aborted === true;
		if (continuationRun !== undefined) {
			if (continuationRun.stopped) reportContinuationStopped(ctx, "the continuation turn was aborted");
			else continuationRun = undefined;
			return;
		}
		// Pi settled the run before it started, and nothing else would end the operation.
		if (operation?.phase === "awaiting-continuation-start") {
			reportHandoffFailure(ctx, "the continuation did not start");
			return;
		}
		if (operation?.phase === "awaiting-handoff") {
			if (aborted) {
				operation.userAborted = true;
				reportHandoffFailure(ctx, "the original run was aborted");
				return;
			}
			startHandoff(ctx, operation);
			return;
		}
		if (operation?.phase !== "awaiting-settlement") return;
		if (operation.handoffTurnAborted || aborted) {
			operation.userAborted ||= aborted;
			reportHandoffFailure(ctx, "the handoff turn was aborted");
			return;
		}
		if (!operation.writeSucceeded && !hasActiveWriteTool()) {
			fallBackToBuiltInCompaction(ctx, operation);
			return;
		}
		if (operation.writeFailed || !operation.writeSucceeded) {
			reportHandoffFailure(ctx, "the handoff file was not written successfully");
			return;
		}
		if (!validHandoff(operation.handoffPath)) {
			reportHandoffFailure(ctx, "the handoff file is invalid");
			return;
		}

		pi.appendEntry(handoffBoundaryEntryType, { handoffPath: operation.handoffPath });
		const boundaryId = ctx.sessionManager.getLeafId();
		if (boundaryId === null) {
			reportHandoffFailure(ctx, "the handoff boundary could not be recorded");
			return;
		}
		operation.boundaryId = boundaryId;
		operation.phase = "awaiting-replacement";
		const completedOperation = operation;
		try {
			ctx.compact({
				onComplete: () => {
					if (operation !== completedOperation) return;
					automaticHandoffFailed = false;
					automaticHandoffAttempted = false;
					const continuationPrompt = `Read and follow ${completedOperation.handoffPath}`;
					operation.phase = "awaiting-continuation";
					operation.continuationPrompt = continuationPrompt;
					sendPrompt(ctx, operation, continuationPrompt, "the continuation prompt could not be started");
				},
				onError: () => {
					if (operation === completedOperation) reportHandoffFailure(ctx, "the replacement compaction failed");
				},
			});
		} catch {
			reportHandoffFailure(ctx, "the replacement compaction could not be started");
		}
	});
}
