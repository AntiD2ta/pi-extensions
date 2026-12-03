import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { CHILD_ENTRY, type Child } from "../children.ts";
import { GUARD_TIMING } from "../guardian.ts";
import extension, { type Delivered, type Details, type Timing } from "../index.ts";
import { REPORT_INTRO } from "../report.ts";
import { type FakeHosts, installFakeHosts, restored, setEnv, tempDir, touch, until, useProfiles } from "./support.ts";

/** What a report starts with: it says once that what follows is a child's output. */
export const intro = REPORT_INTRO;

/** What a report calls a child: its name, and the id and round that tell it from any other child and any other round. */
export const labelOf = (child: Pick<Child, "name" | "sessionDir" | "round">) => `${child.name} (id ${basename(child.sessionDir)}, round ${child.round})`;

/** A child's reply as a report shows it, in its fence. */
export const fenced = (name: string, text: string) => `<subagent-output name="${name}">\n${text}\n</subagent-output>`;

export interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: Details;
	isError?: boolean;
}

type Execute = (
	toolCallId: string,
	params: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: undefined,
	ctx: { cwd: string },
) => Promise<ToolResult>;

interface RegisteredTool {
	name: string;
	description: string;
	parameters: unknown;
	execute: Execute;
}

/** One `pi.sendMessage` call. */
export interface Sent {
	message: { customType: string; content: string; display: boolean; details: Delivered };
	options: { triggerTurn?: boolean; deliverAs?: string } | undefined;
}

export type HostName = "app" | "tui" | "t3" | "none";
export type StartReason = "startup" | "reload" | "new" | "resume" | "fork";
export type ShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

/** What a session keeps: the entries an extension appends, shared by every runtime that opens it. */
export interface Session {
	id: string;
	entries: Array<Record<string, unknown>>;
	/** The child records persisted so far, in order, as `[event, record]`. */
	children(): Array<[string, Child]>;
}

export function newSession(id: string): Session {
	const entries: Array<Record<string, unknown>> = [];
	return {
		id,
		entries,
		children: () =>
			entries.flatMap((entry) => {
				const data = entry.customType === CHILD_ENTRY ? (entry.data as { event: string; child: Child }) : undefined;
				return data ? [[data.event, data.child] as [string, Child]] : [];
			}),
	};
}

const hostEnv: Record<HostName, Record<string, string>> = {
	app: { HC_TERMINAL_ID: "t1w" },
	tui: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" },
	t3: { T3CODE_THREAD_ID: "thread-1" },
	none: {},
};

const allHostVariables = ["HC_TERMINAL_ID", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "T3CODE_THREAD_ID"];

/** Delays short enough for tests. A test that needs a wider batch window passes its own. */
const testTiming: Timing = { batchMs: 400, cycleMs: 50, retryMs: 50, guardMs: 200, giveUpMs: GUARD_TIMING.giveUpMs };

const isWait = (call: string[]) => (call[0] === "hc" ? call[1] === "wait" : call[1] === "agent" && call[2] === "wait");
const isProbe = (call: string[]) => (call[0] === "hc" ? call[1] === "get" : call[1] === "agent" && call[2] === "get");

/** One loaded copy of the extension, as Pi holds it between a `session_start` and a `session_shutdown`. */
export interface Runtime {
	tool: RegisteredTool | undefined;
	/** Messages this runtime sent to the parent. */
	sent: Sent[];
	/** Hold messages as Pi's queue does while the parent is busy: they land only when `land` says so. */
	hold: boolean;
	/** Land a sent message in the parent's transcript, as Pi does when it takes the message from its queue. */
	land(index?: number): void;
	/** How many times what a monitor saw of a child has gone into the child's queue. It waits there behind what is queued before it. */
	queued(): number;
	/** Hold tool results between a tool returning and Pi writing the result to the transcript: they land only when `landResult` says so. */
	holdResults: boolean;
	/** Land the oldest held tool result: Pi's `message_end` for it, and then the transcript entry. */
	landResult(): void;
	/** Pi's `message_end` for a sent message, without the transcript entry Pi writes just after it: Pi dying in between. */
	endMessage(index?: number): void;
	/** The parent starts a run, so Pi would queue what is sent now: `agent_start`. */
	startRun(): Promise<void>;
	/** The parent's run settles, and it is idle again: `agent_settled`. */
	endRun(): Promise<void>;
	call(params: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
	/** Fire `session_start` the way Pi does. */
	start(reason?: StartReason): Promise<void>;
	/** Fire `session_shutdown` the way Pi does. */
	shutdown(reason?: ShutdownReason): Promise<void>;
}

export interface Harness extends Runtime {
	/** Working directory handed to the tool. */
	cwd: string;
	/** Temp root (TMPDIR). */
	tmp: string;
	/** The agent dir: it holds the profile file, and the children's session dirs under `subagents/<parent session id>/`. */
	agentDir: string;
	hosts: FakeHosts;
	paths: { childExtension: string; researchExtension: string };
	session: Session;
	/** Another copy of the extension on the same session and host, as after a reload. */
	load(options?: { session?: Session; timing?: Partial<Timing> }): Runtime;
	/** Host calls except the monitors' waits and the adoption probes. */
	calls(): string[][];
	/** The monitors' wait calls. */
	waits(): string[][];
	/** Process ids of the monitors' wait commands, in call order. */
	waitPids(): number[];
	/** When each of the monitors' wait commands started, in call order, in milliseconds. */
	waitTimes(): number[];
	/** The adoption probes: `hc get` and `herdr agent get`. */
	probes(): string[][];
	/** Every child session dir created so far, whichever parent session it belongs to. */
	sessionDirs(): string[];
	/** The host names of the children that a guardian ends if Pi dies, in name order. */
	guards(): string[];
	/** Process ids of the guardian of a child. */
	guardians(hostName: string): number[];
}

const harnessed = new WeakSet<TestContext>();

/** Load the extension for one host against fake `hc`/`herdr` binaries and a temp profile file. */
export function harness(t: TestContext, host: HostName, options: { timing?: Partial<Timing>; realTiming?: boolean } = {}): Harness {
	// A second harness would register its quit hook after the first one's environment restore, so it would quit with the real PATH.
	if (harnessed.has(t)) throw new Error("one harness per test: a second one quits after the first one's environment is restored, and could reach a real hc or herdr");
	harnessed.add(t);
	// Hooks run in registration order. Quit every runtime first, while PATH still holds the fake
	// hosts, so cleanup commands can never reach a real hc or herdr.
	const runtimes: Runtime[] = [];
	const quitting = new Set<Runtime>();
	t.after(async () => {
		for (const runtime of runtimes) {
			if (!quitting.has(runtime)) await runtime.shutdown("quit");
		}
	});
	const root = tempDir(t);
	const cwd = join(root, "work");
	const tmp = join(root, "tmp");
	mkdirSync(cwd);
	mkdirSync(tmp);
	const paths = {
		childExtension: touch(join(root, "ext", "child.ts")),
		researchExtension: touch(join(root, "ext", "research.ts")),
	};
	const agentDir = useProfiles(t, {
		childExtensions: [paths.childExtension],
		profiles: {
			advisor: { tools: [] },
			repository: { tools: ["read", "grep", "find", "ls"] },
			research: { tools: ["web_search", "fetch_content"], extensions: [paths.researchExtension] },
			classifier: { tools: ["read", "codemode"], extensions: ["builtin:codemode"] },
		},
	});
	const hosts = installFakeHosts(t);
	setEnv(t, { TMPDIR: tmp, ...Object.fromEntries(allHostVariables.map((name) => [name, undefined])), ...hostEnv[host] });
	const session = newSession("session-1");

	const load = (loadOptions: { session?: Session; timing?: Partial<Timing> } = {}): Runtime => {
		const target = loadOptions.session ?? session;
		let tool: RegisteredTool | undefined;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
		const sent: Sent[] = [];
		const landed = new Set<number>();
		const state = { hold: false, holdResults: false, queued: 0 };
		const heldResults: Array<() => void> = [];
		const ctx = { cwd, sessionManager: { getEntries: () => target.entries, getSessionId: () => target.id } };
		// Whatever is on PATH once the environment is restored may be the real hc and herdr: nothing here runs then.
		const refuseRestored = () => {
			if (restored.has(t)) throw new Error("the harness's environment was restored: it runs no host commands now");
		};
		const endMessage = (index = sent.length - 1) => {
			const { message } = sent[index];
			handlers.get("message_end")?.({ type: "message_end", message: { role: "custom", ...message, timestamp: Date.now() } }, ctx);
		};
		const land = (index = sent.length - 1) => {
			const { message } = sent[index];
			if (landed.has(index)) return;
			landed.add(index);
			// Pi tells the extensions a message has ended, and writes it to the session just after.
			endMessage(index);
			target.entries.push({ type: "custom_message", id: `message-${target.entries.length}`, customType: message.customType, content: message.content, display: message.display, details: message.details });
		};
		const pi = {
			registerTool(registered: RegisteredTool) {
				tool = registered;
			},
			on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
				handlers.set(event, handler);
			},
			sendMessage(message: Sent["message"], sendOptions: Sent["options"]) {
				sent.push({ message, options: sendOptions });
				if (!state.hold) land();
			},
			appendEntry(customType: string, data: unknown) {
				// Like Pi's session manager, keep the object itself: a later change to it shows in the entry.
				target.entries.push({ type: "custom", id: `entry-${target.entries.length}`, customType, data });
			},
		};
		extension(pi as unknown as ExtensionAPI, {
			...(options.realTiming ? {} : testTiming),
			...options.timing,
			...loadOptions.timing,
			queued: () => {
				state.queued += 1;
			},
		});
		const runtime: Runtime = {
			get tool() {
				return tool;
			},
			sent,
			get hold() {
				return state.hold;
			},
			set hold(value: boolean) {
				state.hold = value;
			},
			land,
			endMessage,
			startRun: async () => {
				await handlers.get("agent_start")?.({ type: "agent_start" }, ctx);
			},
			endRun: async () => {
				await handlers.get("agent_settled")?.({ type: "agent_settled" }, ctx);
			},
			call: async (params, signal) => {
				refuseRestored();
				if (!tool) throw new Error("the extension registered no tool");
				const result = await tool.execute("call-1", params, signal, undefined, ctx);
				const message = { role: "toolResult", toolCallId: "call-1", toolName: "subagent", content: result.content, details: result.details, isError: result.isError ?? false };
				// Pi tells the extensions the tool result has ended, and appends it to the transcript as a message just after.
				const write = () => {
					handlers.get("message_end")?.({ type: "message_end", message: { ...message, timestamp: Date.now() } }, ctx);
					target.entries.push({ type: "message", id: `result-${target.entries.length}`, message });
				};
				if (state.holdResults) heldResults.push(write);
				else write();
				return result;
			},
			queued: () => state.queued,
			get holdResults() {
				return state.holdResults;
			},
			set holdResults(value: boolean) {
				state.holdResults = value;
			},
			landResult: () => heldResults.shift()?.(),
			start: async (reason = "startup") => {
				refuseRestored();
				await handlers.get("session_start")?.({ type: "session_start", reason }, ctx);
			},
			shutdown: async (reason = "quit") => {
				refuseRestored();
				if (reason === "quit") quitting.add(runtime);
				await handlers.get("session_shutdown")?.({ type: "session_shutdown", reason }, ctx);
			},
		};
		runtimes.push(runtime);
		return runtime;
	};

	const names = (dir: string) => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	};
	const sessionsRoot = join(agentDir, "subagents");
	const guardDir = join(sessionsRoot, ".guard");
	const guardFiles = () => names(guardDir).filter((name) => name.endsWith(".json")).sort().map((name) => join(guardDir, name));
	const calls = () => hosts.calls().filter((call) => !isWait(call) && !isProbe(call));
	const first = load();
	return {
		get tool() {
			return first.tool;
		},
		sent: first.sent,
		get hold() {
			return first.hold;
		},
		set hold(value: boolean) {
			first.hold = value;
		},
		land: first.land,
		queued: first.queued,
		get holdResults() {
			return first.holdResults;
		},
		set holdResults(value: boolean) {
			first.holdResults = value;
		},
		landResult: first.landResult,
		endMessage: first.endMessage,
		startRun: first.startRun,
		endRun: first.endRun,
		call: first.call,
		start: first.start,
		shutdown: first.shutdown,
		cwd,
		tmp,
		agentDir,
		hosts,
		paths,
		session,
		load,
		calls,
		waits: () => hosts.calls().filter(isWait),
		waitPids: () => hosts.pids().filter((_pid, index) => isWait(hosts.calls()[index])),
		waitTimes: () => hosts.times().filter((_time, index) => isWait(hosts.calls()[index])),
		probes: () => hosts.calls().filter(isProbe),
		sessionDirs: () =>
			names(sessionsRoot)
				.filter((parent) => parent !== ".guard")
				.flatMap((parent) => names(join(sessionsRoot, parent)).map((child) => join(sessionsRoot, parent, child))),
		guards: () => guardFiles().map((file) => basename(file, ".json")),
		guardians: (hostName) => {
			// Match the guardian's own command line, not a shell that merely mentions the path.
			const file = join(guardDir, `${hostName}.json`);
			const listing = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
			return listing
				.split("\n")
				.filter((line) => line.includes("guardian.ts") && line.includes(file))
				.map((line) => Number(line.trim().split(/\s+/)[0]));
		},
	};
}

export const startParams = {
	action: "start",
	name: "review",
	task: "Review src/x.ts",
	model: "provider/model",
	thinking: "high",
	profiles: ["repository"],
};

export function childOf(result: ToolResult): Child {
	if (!result.details.child) throw new Error("result has no child");
	return result.details.child;
}

/** The host's answer to a wait when the child has stopped working. */
export const HC_DONE = JSON.stringify({ ended: true, reason: "status", status: "done" });
/** The host's answer when the child is blocked on a question or a permission. */
export const HC_BLOCKED = JSON.stringify({ ended: true, reason: "status", status: "blocked" });
/** The host's answer when the child hit an error. */
export const HC_ERROR = JSON.stringify({ ended: true, reason: "status", status: "error" });
/** The host's answer when the child's program ended with a code. */
export const hcExited = (code: number) => JSON.stringify({ ended: true, reason: "exit", exit_code: code, signal: null, status: "done" });
/** The host's answer to a wait that ran out of time with the child still working. */
export const HC_TIMEOUT = JSON.stringify({ ended: false, reason: "timeout", status: "working" });

/** Wait until the child has a result, or a failure, that is queued for delivery: settled, but not yet sent. */
export const untilSettled = (h: Pick<Harness, "call">, name = "review") =>
	until(async () => {
		const child = (await h.call({ action: "list" })).details.children?.find((entry) => entry.name === name);
		return (child?.status === "complete" || child?.status === "failed") && child.delivered === false;
	});

/**
 * Let the children settle while the parent is in a run, so that their reports wait together however long the batch window
 * is, and then end the run: they all go out at once, in as many messages as it takes. `settle` is what makes them settle.
 */
export async function settleTogether(h: Pick<Harness, "call" | "startRun" | "endRun">, names: string[], settle: () => void) {
	await h.startRun();
	settle();
	for (const name of names) await untilSettled(h, name);
	await h.endRun();
}

/** Wait until the monitors have asked the host `count` more times: that many more cycles of deciding what the host said. */
export async function untilWaits(h: Pick<Harness, "waits">, count: number) {
	const before = h.waits().length;
	await until(() => h.waits().length >= before + count);
}
