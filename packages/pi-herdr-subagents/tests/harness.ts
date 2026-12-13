import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, MessageRenderer } from "@earendil-works/pi-coding-agent";

import { CHILD_ENTRY, type Child } from "../children.ts";
import { GUARD_TIMING } from "../guardian.ts";
import extension, { type Delivered, type Details, type Timing } from "../index.ts";
import { REPORT_INTRO } from "../report.ts";
import { errorMessage } from "../util.ts";
import { bounded, type FakeHosts, guardianPids, installFakeHosts, jsonl, restored, setEnv, tempDir, touch, until, useFakeNode, useProfiles, WAIT_MS } from "./support.ts";

/** What a report starts with: it says once that what follows is a child's output. */
export const intro = REPORT_INTRO;

/** What a report calls a child: its name, and the id and round that tell it from any other child and any other round, and the update of a later reply. */
export const labelOf = (child: Pick<Child, "name" | "sessionDir" | "round" | "updates">) => `${child.name} (id ${basename(child.sessionDir)}, round ${child.round}${child.updates ? `, update ${child.updates}` : ""})`;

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

/** What a test may read of the registered tool. Its executor is not here: `call` is the only way to run it, and it refuses once the environment is restored. */
export type ToolMetadata = Pick<RegisteredTool, "name" | "description" | "parameters">;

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
	/** The file Pi writes the session to, or undefined for a session that is not kept. It is a real file, once Pi would have written it. */
	file: string | undefined;
	/** The session's memory. An entry that Pi appends is here at once, and in the file only once it has been written there. */
	entries: Array<Record<string, unknown>>;
	/** Writes to the file fail from now on, as on a full disk: what is appended after is in the session's memory, and never in the file. */
	failWrites?: boolean;
	/** The child records persisted so far, in order, as `[event, record]`. */
	children(): Array<[string, Child]>;
}

export function newSession(id: string): Session {
	const entries: Array<Record<string, unknown>> = [];
	return {
		id,
		file: join(mkdtempSync(join(tmpdir(), "session-")), `${id}.jsonl`),
		entries,
		children: () =>
			entries.flatMap((entry) => {
				const data = entry.customType === CHILD_ENTRY ? (entry.data as { event: string; child: Child }) : undefined;
				return data ? [[data.event, data.child] as [string, Child]] : [];
			}),
	};
}

/**
 * Add an entry the way Pi's session manager does: to the session's memory first, and then to its file. The file is made once
 * the session holds a user or assistant message, with every entry so far, and entries are appended to it after.
 */
function append(session: Session, entry: Record<string, unknown>) {
	session.entries.push(entry);
	if (session.file === undefined || session.failWrites) return;
	if (existsSync(session.file)) appendFileSync(session.file, jsonl([entry]));
	else if (session.entries.some((held) => held.type === "message" && ["user", "assistant"].includes((held.message as { role: string }).role))) writeFileSync(session.file, jsonl(session.entries));
}

/** Give a session a conversation. Pi writes a session's entries to its file only once it holds a user or assistant message. */
export const converse = (session: Session) => append(session, { type: "message", id: `message-${session.entries.length}`, message: { role: "user", content: "hello" } });

const hostEnv: Record<HostName, Record<string, string>> = {
	app: { HC_TERMINAL_ID: "t1w" },
	tui: { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1" },
	t3: { T3CODE_THREAD_ID: "thread-1" },
	none: {},
};

const allHostVariables = ["HC_TERMINAL_ID", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "T3CODE_THREAD_ID"];

/**
 * Delays short enough for tests. A test that needs a wider batch window passes its own. The look at the session file of a child whose result is
 * out is off, so that a test in which the host says when a child stopped is not overtaken by it: the tests of that look pass a short one.
 */
const testTiming: Timing = { batchMs: 400, cycleMs: 50, retryMs: 50, fileMs: 60_000, guardMs: 200, giveUpMs: GUARD_TIMING.giveUpMs };

const isWait = (call: string[]) => (call[0] === "hc" ? call[1] === "wait" : call[1] === "agent" && call[2] === "wait");
const isProbe = (call: string[]) => (call[0] === "hc" ? call[1] === "get" : call[1] === "agent" && call[2] === "get");

/** One loaded copy of the extension, as Pi holds it between a `session_start` and a `session_shutdown`. */
export interface Runtime {
	tool: ToolMetadata | undefined;
	/** Messages this runtime sent to the parent. */
	sent: Sent[];
	/** What this runtime told the person through the interface, as `ctx.ui.notify` does. */
	notified: Array<{ message: string; type?: string }>;
	/** The renderers this runtime registered for custom messages, by type, as Pi keeps them. */
	renderers: ReadonlyMap<string, MessageRenderer>;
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
	/** Process ids of the guardian of a child, or of every child of this agent dir when no host name is given. */
	guardians(hostName?: string): number[];
	/** Have the fake host note, as each call reaches it from now on, which guardians of this agent dir run: `hosts.watched()` has them. */
	watchGuardians(): void;
}

/**
 * End every runtime of a test, one after the other: a quit the test began is waited for, and the others are made here. A quit that is
 * held up for longer than a wait may take fails the test, and does not hang the run, nor keep the runtimes after it from quitting:
 * what holds it up is let go with `release`, so that it ends here, with the fake hosts still first on PATH, and not after the
 * environment is back. One that is held after that fails the test too. Every failure is reported.
 */
export async function quitAll(runtimes: readonly Runtime[], begun: ReadonlyMap<Runtime, Promise<void>>, release: () => void, ms = WAIT_MS) {
	const failures: unknown[] = [];
	for (const runtime of runtimes) {
		// How a quit the test began ended is for the test to have seen. Whether it ended is for the teardown.
		const quit = begun.get(runtime)?.catch(() => undefined) ?? runtime.shutdown("quit");
		try {
			await bounded(quit, ms);
		} catch (error) {
			failures.push(error);
			release();
			await bounded(quit.catch(() => undefined), ms).catch((late: unknown) => failures.push(late));
		}
	}
	if (failures.length > 1) throw new AggregateError(failures, failures.map(errorMessage).join("; "));
	if (failures.length === 1) throw failures[0];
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
	/** The quits the test began itself, by runtime: the teardown waits for them. */
	const begun = new Map<Runtime, Promise<void>>();
	t.after(() => quitAll(runtimes, begun, () => hosts.release()));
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
		const notified: Runtime["notified"] = [];
		const renderers = new Map<string, MessageRenderer>();
		const landed = new Set<number>();
		const state = { hold: false, holdResults: false, queued: 0 };
		const heldResults: Array<() => void> = [];
		const ctx = {
			cwd,
			sessionManager: { getEntries: () => target.entries, getSessionId: () => target.id, getSessionFile: () => target.file },
			ui: { notify: (message: string, type?: string) => notified.push({ message, type }) },
		};
		// Whatever is on PATH once the environment is restored may be the real hc and herdr: nothing here runs then.
		const refuseRestored = () => {
			if (restored.has(t)) throw new Error("the harness's environment was restored: it runs no host commands now");
		};
		const endMessage = (index = sent.length - 1) => {
			const { message } = sent[index];
			handlers.get("message_end")?.({ type: "message_end", message: { role: "custom", ...message, timestamp: Date.now() } }, ctx);
		};
		const land = (index = sent.length - 1, told = true) => {
			const { message } = sent[index];
			if (landed.has(index)) return;
			landed.add(index);
			// Pi tells the extensions a message has ended, and writes it to the session just after.
			if (told) endMessage(index);
			append(target, { type: "custom_message", id: `message-${target.entries.length}`, customType: message.customType, content: message.content, display: message.display, details: message.details });
		};
		const pi = {
			registerTool(registered: RegisteredTool) {
				tool = registered;
			},
			registerMessageRenderer(customType: string, renderer: MessageRenderer) {
				renderers.set(customType, renderer);
			},
			on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
				handlers.set(event, handler);
			},
			sendMessage(message: Sent["message"], sendOptions: Sent["options"]) {
				sent.push({ message, options: sendOptions });
				// Pi appends a message that starts no turn at once, and tells no extension that it ended: only a message that goes through its agent loop does.
				if (!state.hold) land(undefined, sendOptions?.triggerTurn === true);
			},
			appendEntry(customType: string, data: unknown) {
				// Like Pi's session manager, keep the object itself: a later change to it shows in the entry.
				append(target, { type: "custom", id: `entry-${target.entries.length}`, customType, data });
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
				return tool && { name: tool.name, description: tool.description, parameters: tool.parameters };
			},
			sent,
			notified,
			renderers,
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
					append(target, { type: "message", id: `result-${target.entries.length}`, message });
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
				const ended = Promise.resolve(handlers.get("session_shutdown")?.({ type: "session_shutdown", reason }, ctx));
				if (reason === "quit") begun.set(runtime, ended);
				await ended;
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
	const calls = () => hosts.calls().filter((call) => !isWait(call) && !isProbe(call));
	const first = load();
	return {
		get tool() {
			return first.tool;
		},
		sent: first.sent,
		notified: first.notified,
		renderers: first.renderers,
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
		guardians: (hostName) => guardianPids(hostName === undefined ? `${guardDir}/` : join(guardDir, `${hostName}.json`)),
		watchGuardians: () => hosts.watch(`${guardDir}/`),
	};
}

/** A tool list as long as a profile file can make it: the profile `wide`, written to the agent dir. Returns its names, as the profile holds them. */
export function wideProfile(h: Pick<Harness, "agentDir">): string[] {
	const tools = Array.from({ length: 60 }, (_, index) => `tool_number_${index}`);
	writeFileSync(join(h.agentDir, "subagent-profiles.json"), JSON.stringify({ profiles: { wide: { tools } } }));
	return tools;
}

/**
 * From now until the test ends no node can run a guardian: Pi's node is gone, and the node on PATH, in front of any real one, ends with
 * status 9, as one that has no `--experimental-strip-types` does.
 */
export function withoutNode(t: TestContext, h: Pick<Harness, "tmp">) {
	const real = process.execPath;
	process.execPath = join(h.tmp, "node");
	t.after(() => {
		process.execPath = real;
	});
	useFakeNode(t, "exit 9");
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

/** The name the host was first asked to call the child: the App's terminal name, or the label of the TUI's tab. */
export function hostNameOf(calls: string[][]): string {
	const [first] = calls;
	return first[first.indexOf(first[0] === "hc" ? "--name" : "--label") + 1];
}

/** Wait until the child has a guardian process of its own: what ends it if Pi dies. */
export const untilGuarded = (h: Pick<Harness, "guardians">, hostName: string) => until(() => h.guardians(hostName).length === 1);

/** Wait until no guardian process serves the child, or, with no name, any child: it was removed, or never guarded. A guardian ends a moment after the child is let go. */
export const untilUnguarded = (h: Pick<Harness, "guardians">, hostName?: string) => until(() => h.guardians(hostName).length === 0);

/** Wait until the monitors have asked the host `count` more times: that many more cycles of deciding what the host said. */
export async function untilWaits(h: Pick<Harness, "waits">, count: number) {
	const before = h.waits().length;
	await until(() => h.waits().length >= before + count);
}
