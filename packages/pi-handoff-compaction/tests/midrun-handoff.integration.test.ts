import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";

import powerlineFooter from "../../pi-powerline-footer/index.ts";
import { compactionEntries, fauxSession, messageText, readLargeFile, reserveTokens, thresholdCrossingWrite, within, writeHandoff, writeLargeFile } from "./faux-session.ts";

test("a threshold crossed mid-run starts the handoff before the run's next request", async (t) => {
	const { manager, session, requests, reasons, turnEndTokens, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt"]);
	assert.equal(unusedReplies(), 0);
	// Pi's own threshold started it, below the extension's 90 percent trigger at 9,000 tokens.
	assert.equal(reasons[0], "threshold");
	assert.ok((turnEndTokens[0] ?? 0) >= 7_000 && (turnEndTokens[0] ?? 0) < 9_000, `saw ${turnEndTokens[0]} tokens`);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction?.fromHook, "the handoff replaces the context, not Pi's summary");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
});

// Pi checks its threshold before it sends a prompt, so the run that prompt starts has no request yet.
test("a threshold crossed before the run's first request starts the handoff before that request", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		earlierRequest: "x".repeat(30_000),
		agentReplies: [
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, ["handoff prompt", "tool result", "continuation prompt"]);
	assert.equal(unusedReplies(), 0);
	assert.equal(compactionEntries(manager).length, 1);
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
});

test("a handoff that is not written after the run was cut off is reported once and the run is not resumed", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			fauxAssistantMessage("Done."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "failure");
	await session.waitForIdle();

	assert.deepEqual(notifications, [
		"Handoff compaction failed before context replacement: the handoff file was not written successfully. The conversation was not compacted. Automatic compaction is left to Pi until a handoff succeeds.",
	]);
	assert.deepEqual(requests, ["Original task", "handoff prompt"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "failure"]);
	assert.deepEqual(compactionEntries(manager), []);
});

// The next run's first tool batch takes the context past the extension's 90 percent trigger, before any turn can report lower usage.
test("a successful mid-run handoff does not cancel the next run's trigger", async (t) => {
	const { root, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["read", "write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
			readLargeFile,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Second task resumed."),
		],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();
	await session.prompt("Second task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, [
		"Original task", "handoff prompt", "tool result", "continuation prompt",
		"Second task", "handoff prompt", "tool result", "continuation prompt",
	]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "release", "hold", "release"]);
	assert.deepEqual(notifications, []);
});

// The continuation is an ordinary run. Its threshold checks used to be cancelled until it settled, so a run that refilled the context was compacted on the user's next prompt instead.
test("a continuation that refills the context past Pi's threshold is handed off during its run, not on the next prompt", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
			fauxAssistantMessage("Next answer."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();
	await session.prompt("Next task");

	assert.deepEqual(requests, [
		"Original task", "handoff prompt", "tool result", "continuation prompt",
		"handoff prompt", "tool result", "continuation prompt",
		"Next task",
	]);
	assert.equal(unusedReplies(), 0);
	const compactions = compactionEntries(manager);
	assert.equal(compactions.length, 2, "each handoff replaces the context once");
	assert.ok(compactions.every((entry) => entry.fromHook), "the handoffs replace the context, not Pi's summary");
	assert.deepEqual(coordination, ["hold", "release", "hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Next answer\./);
});

test("the next prompt after a continuation that stayed small starts a run with no handoff pending", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
			fauxAssistantMessage("Next answer."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();
	await session.prompt("Next task");

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "Next task"]);
	assert.equal(unusedReplies(), 0);
	assert.equal(compactionEntries(manager).length, 1);
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
});

test("the extension's own 90 percent trigger cuts the continuation run like any run", async (t) => {
	const { root, manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["read", "write"],
		agentReplies: [
			readLargeFile,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			readLargeFile,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
		],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, [
		"Original task", "handoff prompt", "tool result", "continuation prompt",
		"handoff prompt", "tool result", "continuation prompt",
	]);
	assert.equal(unusedReplies(), 0);
	assert.equal(compactionEntries(manager).length, 2);
	assert.deepEqual(coordination, ["hold", "release", "hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Task resumed\./);
});

// Queued input protects the continuation like any run: Pi compacts and delivers the message once.
test("a follow-up queued during the continuation is delivered once after Pi's own compaction when the continuation crosses the threshold", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			() => {
				void session.followUp("Follow-up task");
				return thresholdCrossingWrite();
			},
			fauxAssistantMessage("Task resumed."),
			fauxAssistantMessage("Follow-up done."),
		],
	});

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "tool result", "Follow-up task"]);
	assert.equal(unusedReplies(), 0);
	const [handoff, ...native] = compactionEntries(manager);
	assert.ok(handoff?.fromHook, "the first compaction is the handoff");
	assert.ok(native.length > 0 && native.every((entry) => !entry.fromHook), "Pi summarized the continuation, the handoff did not run again");
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.equal(session.pendingMessageCount, 0);
});

// Pi queues input typed during a run as a steering or follow-up message. The handoff gate no longer applies once the continuation runs.
test("input typed while the continuation runs is queued by Pi, not rejected by the handoff", async (t) => {
	let typeInput = () => {};
	const { session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			() => {
				typeInput();
				return fauxAssistantMessage("Task resumed.");
			},
			fauxAssistantMessage("Steering done."),
		],
	});
	typeInput = () => { void session.prompt("Steering task", { source: "interactive", streamingBehavior: "steer" }); };

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "Steering task"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
});

// The operation ended when the continuation run started, so Powerline has already released its hold. Only the notice is left.
for (const [label, stopContinuation] of [
	["an abort", (pressEscape: () => void) => { pressEscape(); return fauxAssistantMessage("Task resumed."); }],
	["a provider error", () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" })],
] as const) {
	test(`${label} during the continuation says that compaction succeeded and names the handoff document`, async (t) => {
		let handoffPath: string | undefined;
		let pressEscape = () => {};
		const { session, coordination, notifications, handoffEnded } = await fauxSession(t, {
			tools: ["write"],
			reserveTokens,
			agentReplies: [
				thresholdCrossingWrite,
				writeHandoff,
				fauxAssistantMessage("Handoff complete."),
				(context) => {
					handoffPath = messageText(context.messages.at(-1)?.content).replace("Read and follow ", "");
					return stopContinuation(pressEscape);
				},
			],
		});
		pressEscape = () => { void session.abort(); };

		await session.prompt("Original task");
		assert.equal(await handoffEnded(), "release");
		await session.waitForIdle();

		assert.deepEqual(coordination, ["hold", "release"]);
		assert.deepEqual(notifications, [
			`Handoff compaction succeeded, but the continuation stopped: the continuation turn was aborted. To resume, ask the agent to read and follow ${handoffPath}.`,
		]);
	});
}

// An abort would leave Pi's queued messages in its queue, where they would run inside the handoff. Pi compacts instead.
for (const [label, afterCrossing] of [
	["tool-continuing", [fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "notes" }), { stopReason: "toolUse" }), fauxAssistantMessage("Original task done.")]],
	["naturally closing", [fauxAssistantMessage("Original task done.")]],
] as const) {
	test(`a follow-up queued before Pi's threshold is delivered once after Pi's own compaction in a ${label} run`, async (t) => {
		const { manager, session, requests, reasons, coordination, notifications, unusedReplies } = await fauxSession(t, {
			tools: ["write"],
			reserveTokens,
			agentReplies: [
				() => {
					void session.followUp("Follow-up task");
					return thresholdCrossingWrite();
				},
				...afterCrossing,
				fauxAssistantMessage(fauxToolCall("write", { path: "follow-up.txt", content: "changelog" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("Follow-up done."),
			],
		});

		await session.prompt("Original task");
		await session.waitForIdle();

		assert.deepEqual(requests, [
			"Original task",
			...afterCrossing.map(() => "tool result"),
			"Follow-up task",
			"tool result",
		]);
		assert.equal(unusedReplies(), 0);
		assert.ok(reasons.every((reason) => reason === "threshold"), `Pi's own compaction ran alone: ${reasons}`);
		const compactions = compactionEntries(manager);
		assert.ok(compactions.length > 0 && compactions.every((entry) => !entry.fromHook), "Pi summarized, the handoff did not replace the context");
		assert.deepEqual(coordination, []);
		assert.deepEqual(notifications, []);
		assert.equal(session.pendingMessageCount, 0);
	});
}

// Pi has already taken a steering message from its queue when it checks the threshold, but has not delivered it.
// The earlier request and the first turn together cross the threshold, and Pi's cut leaves only that turn, so one compaction is enough.
test("a steering message queued before Pi's threshold is delivered once after Pi's own compaction", async (t) => {
	const { manager, session, requests, reasons, coordination, notifications, unusedReplies } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		earlierRequest: "x".repeat(25_000),
		agentReplies: [
			() => {
				void session.steer("Steering task");
				return fauxAssistantMessage(fauxToolCall("write", { path: "original-task.txt", content: "x".repeat(5_000) }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Steering done."),
		],
	});

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "Steering task"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(reasons, ["threshold"]);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction && !compaction.fromHook, "Pi summarized, the handoff did not replace the context");
	assert.deepEqual(coordination, []);
	assert.deepEqual(notifications, []);
	assert.equal(session.pendingMessageCount, 0);
});

// `before_agent_start` runs between Pi's threshold check and the run's start, and can remove the write tool.
test("a threshold crossed before the run's first request does not cut a run whose write tool a hook removed", async (t) => {
	const { manager, session, requests, coordination, notifications, unusedReplies } = await fauxSession(t, {
		tools: ["read", "write"],
		reserveTokens,
		earlierRequest: "x".repeat(30_000),
		extensions: [(pi) => { pi.on("before_agent_start", () => { pi.setActiveTools(["read"]); }); }],
		agentReplies: [fauxAssistantMessage("Original task done.")],
	});

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task"]);
	assert.equal(unusedReplies(), 0);
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.deepEqual(notifications, []);
	assert.match(JSON.stringify(manager.buildSessionContext()), /Original task done\./);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction && !compaction.fromHook, "Pi summarized, the handoff did not replace the context");
});

// Pi 1.0 reports an abort that lands while a tool runs as an error response, so only the run's signal says that the user pressed Esc.
for (const [when, abortAt] of [
	["during the response", "response"],
	["while the handoff document is being written", "tool"],
] as const) {
	test(`an abort ${when} of a mid-run handoff is reported without a takeover, and the next threshold starts another handoff`, async (t) => {
		let pressEscape = () => {};
		const { session, requests, coordination, notifications, unusedReplies, handoffEnded } = await fauxSession(t, {
			tools: ["write"],
			reserveTokens,
			extensions: [(pi) => {
				pi.on("tool_call", (event) => {
					if (abortAt === "tool" && event.toolName === "write" && String(event.input.path).includes("pi-handoff-")) pressEscape();
				});
			}],
			agentReplies: [
				thresholdCrossingWrite,
				(context, options, state, model) => {
					if (abortAt === "response") pressEscape();
					return writeHandoff(context, options, state, model);
				},
				writeHandoff,
				fauxAssistantMessage("Handoff complete."),
				fauxAssistantMessage("Task resumed."),
			],
		});
		pressEscape = () => {
			pressEscape = () => {};
			void session.abort();
		};

		await session.prompt("Original task");
		assert.equal(await handoffEnded(), "failure");
		await session.waitForIdle();
		assert.deepEqual(notifications, [
			"Handoff compaction failed before context replacement: the handoff turn was aborted. The conversation was not compacted.",
		]);

		// The context is still over Pi's threshold, so the next prompt is cut at its start for a second handoff.
		await session.prompt("Second task");
		assert.equal(await handoffEnded(), "release");
		await session.waitForIdle();

		assert.deepEqual(requests, ["Original task", "handoff prompt", "handoff prompt", "tool result", "continuation prompt"]);
		assert.equal(unusedReplies(), 0);
		assert.deepEqual(coordination, ["hold", "failure", "hold", "release"]);
		assert.equal(notifications.length, 1);
	});
}

test("input typed while the run is being cut off for a handoff is rejected, and ordinary input works after the handoff", async (t) => {
	let typeLateInput: (() => void) | undefined;
	const { manager, session, requests, coordination, notifications, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		extensions: [(pi) => {
			// Registered after the handoff extension, so the run is already being cut off when the user types.
			pi.on("session_compact_failed", (event) => {
				if (event.reason !== "threshold") return;
				typeLateInput?.();
				typeLateInput = undefined;
			});
		}],
		agentReplies: [
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
			fauxAssistantMessage("Later answer."),
		],
	});
	typeLateInput = () => { void session.prompt("Late input", { source: "interactive", streamingBehavior: "steer" }); };

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(notifications, ["Handoff compaction is in progress. Wait for the continuation prompt to finish."]);
	assert.equal(session.pendingMessageCount, 0);

	await session.prompt("Later request");
	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "Later request"]);
	assert.doesNotMatch(JSON.stringify(manager.getEntries()), /Late input/);
	assert.deepEqual(coordination, ["hold", "release"]);
	assert.equal(notifications.length, 1);
});

// The extension's own trigger fires at 90 percent of the faux model's 10,000-token window and aborts the run. The handoff only claims its compaction once the run has settled.
test("input typed between the 90 percent trigger and its compaction is rejected", async (t) => {
	let typeLateInput = () => {};
	const { root, manager, session, requests, coordination, notifications, handoffEnded } = await fauxSession(t, {
		tools: ["read", "write"],
		// Registered after the handoff extension, so its trigger has already aborted the run when the user types.
		extensions: [(pi) => {
			pi.on("turn_end", () => {
				typeLateInput();
				typeLateInput = () => {};
			});
		}],
		agentReplies: [
			readLargeFile,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Task resumed."),
		],
	});
	writeLargeFile(root);
	typeLateInput = () => { void session.prompt("Late input", { source: "interactive", streamingBehavior: "steer" }); };

	await session.prompt("Original task");
	assert.equal(await handoffEnded(), "release");
	await session.waitForIdle();

	assert.deepEqual(notifications, ["Handoff compaction is in progress. Wait for the continuation prompt to finish."]);
	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt"]);
	assert.equal(session.pendingMessageCount, 0);
	assert.doesNotMatch(JSON.stringify(manager.getEntries()), /Late input/);
	assert.deepEqual(coordination, ["hold", "release"]);
});

test("a message an extension queues after the 90 percent trigger leaves the trigger's compaction to Pi", async (t) => {
	const { root, manager, session, requests, coordination, notifications } = await fauxSession(t, {
		tools: ["read", "write"],
		extensions: [(pi) => {
			// Extension messages pass the input gate, so only the queue check at the compaction sees this one.
			pi.on("turn_end", () => { pi.sendUserMessage("Extension message", { deliverAs: "steer" }); });
		}],
		agentReplies: [readLargeFile],
	});
	writeLargeFile(root);

	await session.prompt("Original task");
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task"], "no handoff prompt");
	assert.deepEqual(coordination, []);
	assert.deepEqual(notifications, []);
	const [compaction, ...others] = compactionEntries(manager);
	assert.equal(others.length, 0);
	assert.ok(compaction && !compaction.fromHook, "Pi summarized, the handoff did not replace the context");
});

// Powerline tells the client about each item it queues and delivers. Anything else reported would be a failure.
function withoutPowerlineNotices(notifications: string[]) {
	return notifications.filter((message) => !/^(Queued for after compaction \(\w+\)|Sent queued item \w+)$/.test(message));
}

// A handoff reply that waits until the test lets it through, so input can be typed while the handoff runs.
function heldHandoff() {
	let started: () => void = () => {};
	let release: () => void = () => {};
	const hasStarted = new Promise<void>((resolve) => { started = resolve; });
	const released = new Promise<void>((resolve) => { release = resolve; });
	const reply: FauxResponseFactory = async (context, options, state, model) => {
		started();
		await released;
		return writeHandoff(context, options, state, model);
	};
	return { reply, hasStarted, release };
}

test("Powerline delivers input held during a mid-run handoff in FIFO order after the continuation", async (t) => {
	let secondDelivered: () => void = () => {};
	const delivered = new Promise<void>((resolve) => { secondDelivered = resolve; });
	const held = heldHandoff();
	const { session, requests, coordination, notifications, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		extensions: [powerlineFooter],
		agentReplies: [
			thresholdCrossingWrite,
			held.reply,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Continuation complete."),
			fauxAssistantMessage("First queued prompt complete."),
			() => {
				secondDelivered();
				return fauxAssistantMessage("Second queued prompt complete.");
			},
		],
	});

	const originalRun = session.prompt("Original task");
	await within(held.hasStarted, () => `the handoff did not start: ${notifications.join("; ")}`);
	assert.deepEqual(requests, ["Original task", "handoff prompt"], "the run must be cut off for the handoff to take its next request");
	await session.prompt("FIFO ONE");
	await session.prompt("FIFO TWO");
	assert.deepEqual(requests, ["Original task", "handoff prompt"], "held input must not reach the model during the handoff");
	held.release();
	await originalRun;
	assert.equal(await handoffEnded(), "release");
	await within(delivered, () => `Powerline did not deliver the held input: ${requests.join(", ")}`);
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "FIFO ONE", "FIFO TWO"]);
	assert.deepEqual(coordination, ["hold", "acknowledged", "release"]);
	assert.deepEqual(withoutPowerlineNotices(notifications), []);
});

// The continuation hands off again, so Powerline holds again. The input held since the first handoff waits for the last continuation.
test("Powerline delivers input held during a handoff after the continuation that handed off again, in FIFO order", async (t) => {
	let secondDelivered: () => void = () => {};
	const delivered = new Promise<void>((resolve) => { secondDelivered = resolve; });
	const held = heldHandoff();
	const { session, requests, coordination, notifications, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		extensions: [powerlineFooter],
		agentReplies: [
			thresholdCrossingWrite,
			held.reply,
			fauxAssistantMessage("Handoff complete."),
			thresholdCrossingWrite,
			writeHandoff,
			fauxAssistantMessage("Handoff complete."),
			fauxAssistantMessage("Continuation complete."),
			fauxAssistantMessage("First queued prompt complete."),
			() => {
				secondDelivered();
				return fauxAssistantMessage("Second queued prompt complete.");
			},
		],
	});

	const originalRun = session.prompt("Original task");
	await within(held.hasStarted, () => `the handoff did not start: ${notifications.join("; ")}`);
	await session.prompt("FIFO ONE");
	await session.prompt("FIFO TWO");
	held.release();
	await originalRun;
	assert.equal(await handoffEnded(), "release");
	assert.equal(await handoffEnded(), "release");
	await within(delivered, () => `Powerline did not deliver the held input: ${requests.join(", ")}`);
	await session.waitForIdle();

	assert.deepEqual(requests, [
		"Original task", "handoff prompt", "tool result", "continuation prompt",
		"handoff prompt", "tool result", "continuation prompt",
		"FIFO ONE", "FIFO TWO",
	]);
	assert.deepEqual(coordination, ["hold", "acknowledged", "release", "hold", "acknowledged", "release"]);
	assert.deepEqual(withoutPowerlineNotices(notifications), []);
});

// Powerline's hold ended when the continuation started, so an abort of that run no longer blocks what it holds.
test("Powerline delivers input held during a handoff after a continuation the user aborted", async (t) => {
	let handoffPath: string | undefined;
	let pressEscape = () => {};
	let delivered: () => void = () => {};
	const queuedDelivered = new Promise<void>((resolve) => { delivered = resolve; });
	const held = heldHandoff();
	const { session, requests, coordination, notifications, handoffEnded } = await fauxSession(t, {
		tools: ["write"],
		reserveTokens,
		extensions: [powerlineFooter],
		agentReplies: [
			thresholdCrossingWrite,
			held.reply,
			fauxAssistantMessage("Handoff complete."),
			(context) => {
				handoffPath = messageText(context.messages.at(-1)?.content).replace("Read and follow ", "");
				pressEscape();
				return fauxAssistantMessage("Task resumed.");
			},
			() => {
				delivered();
				return fauxAssistantMessage("Queued prompt complete.");
			},
		],
	});
	pressEscape = () => { void session.abort(); };

	const originalRun = session.prompt("Original task");
	await within(held.hasStarted, () => `the handoff did not start: ${notifications.join("; ")}`);
	await session.prompt("FIFO ONE");
	held.release();
	await originalRun;
	assert.equal(await handoffEnded(), "release");
	await within(queuedDelivered, () => `Powerline did not deliver the held input: ${requests.join(", ")}`);
	await session.waitForIdle();

	assert.deepEqual(requests, ["Original task", "handoff prompt", "tool result", "continuation prompt", "FIFO ONE"]);
	assert.deepEqual(coordination, ["hold", "acknowledged", "release"]);
	assert.deepEqual(withoutPowerlineNotices(notifications), [
		`Handoff compaction succeeded, but the continuation stopped: the continuation turn was aborted. To resume, ask the agent to read and follow ${handoffPath}.`,
	]);
});
