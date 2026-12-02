import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, defineTool, type ExtensionAPI, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { checkSession, failedWith, type Steering, type Verdict } from "./acceptance.ts";
import { CHILD_ENTRY, type Child, type ChildEntry, type Notice, restoreChildren } from "./children.ts";
import { cleanupChild, detectHost, hostOps } from "./host.ts";
import { watchChild } from "./monitor.ts";
import { agentDir, buildPiArgs, loadProfileFile, resolvePaths, resolveProfiles } from "./profiles.ts";
import { expandHome, unique } from "./util.ts";
import { isAlive, readWatchState, spawnWatcher, watchStateFile, writeWatchState } from "./watcher.ts";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const RESULT_MESSAGE = "subagent-result";

/** Delays in milliseconds. Pi passes none, so these are the defaults. Tests pass shorter ones. */
export interface Timing {
	/** Children that settle within this window of the first one go out in one message. */
	batchMs: number;
	/** The shortest time between two host waits on one child. */
	cycleMs: number;
	/** The pause before the TUI asks again to start an agent in a pane whose shell is not ready. */
	retryMs: number;
}

const DEFAULT_TIMING: Timing = { batchMs: 2000, cycleMs: 5000, retryMs: 2000 };

const DESCRIPTION = [
	"Run Pi child agents the human can see and steer. Children end when Pi quits unless outlive is true. A reload or a session switch keeps them running, and their results still arrive.",
	"Actions: start (name, task, model, thinking and profiles are required; cwd, skills, extensions, outlive are optional), result (name), steer (name, message), stop (name), list (all: true includes stopped children).",
	"profiles add their tools together; [] gives the child no tools.",
	"start returns at once. Start the children, then continue independent work or end your turn. Each child's final reply, or its failure, arrives later as a subagent-result message, which also lists any messages sent to the child after its task, including ones the human typed. Never sleep or poll.",
	"result reads a child's current state without waiting: complete (final reply), pending (still working) or failed.",
].join("\n");

const parameters = Type.Object({
	action: StringEnum(["start", "result", "steer", "stop", "list"] as const, { description: "What to do" }),
	name: Type.Optional(Type.String({ description: "Child name: a-z, 0-9, _ or -, up to 32 characters, unique among live children. Required except for list" })),
	task: Type.Optional(Type.String({ description: "start: the task for the child" })),
	model: Type.Optional(Type.String({ description: "start: model for the child, such as provider/id" })),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "start: thinking level" })),
	profiles: Type.Optional(Type.Array(Type.String(), { description: "start: tool profiles from the profile file, added together; [] means no tools" })),
	cwd: Type.Optional(Type.String({ description: "start: working directory, default the current one" })),
	skills: Type.Optional(Type.Array(Type.String(), { description: "start: skill paths to load" })),
	extensions: Type.Optional(Type.Array(Type.String(), { description: "start: extra extension paths to load" })),
	outlive: Type.Optional(Type.Boolean({ description: "start: keep the child running after Pi quits (default false)" })),
	message: Type.Optional(Type.String({ description: "steer: message to send to the child" })),
	all: Type.Optional(Type.Boolean({ description: "list: include stopped children (default false)" })),
});

type Params = Static<typeof parameters>;

export interface Details {
	action: Params["action"];
	child?: Child;
	children?: Child[];
	/** result: what the session file says. The reply itself stays in the session file. */
	verdict?: Omit<Verdict, "text">;
}

/** The details of a subagent-result message: one entry per child in it. A notice is a child that needs attention but has no result yet. */
export interface Delivered {
	results: Array<{ child: Child; verdict: Omit<Verdict, "text">; notice?: Notice }>;
}

/** What waits out the batch window for a child: its result, or a notice. */
interface Settled {
	child: Child;
	verdict: Verdict;
	notice?: Notice;
	/** The host's words for a notice. */
	note?: string;
}

function need(value: string | undefined, field: string, action: string): string {
	if (value === undefined || value === "") throw new Error(`${action} requires ${field}`);
	return value;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

function withoutReply(verdict: Verdict): Omit<Verdict, "text"> {
	const { text: _reply, ...rest } = verdict;
	return rest;
}

function steeringText(steering: readonly Steering[]): string {
	if (steering.length === 0) return "";
	const lines = steering.map((message) => `- ${message.source}: ${clip(message.text, 500)}`);
	return `\n\nMessages sent to the child after its task (${steering.length}):\n${lines.join("\n")}`;
}

/** The final reply, cut to what a tool result may carry, with a pointer to the rest. `share` children split the limit. */
function replyText(text: string, sessionFile: string | undefined, share: number): string {
	const cut = truncateHead(text, { maxLines: Math.floor(DEFAULT_MAX_LINES / share), maxBytes: Math.floor(DEFAULT_MAX_BYTES / share) });
	if (!cut.truncated) return text;
	return `${cut.content}\n\n[Output truncated: showing ${cut.outputLines} of ${cut.totalLines} lines. Full reply in ${sessionFile}]`;
}

/** A child that has a result, as the parent reads it. */
function resultText(child: Child, verdict: Verdict, share = 1): string {
	const steering = steeringText(verdict.steering);
	if (verdict.status === "complete") return `complete: ${child.name}\n\n${replyText(verdict.text ?? "", verdict.sessionFile, share)}${steering}`;
	return `failed: ${child.name}: ${verdict.reason}${verdict.sessionFile ? `\nSession file: ${verdict.sessionFile}` : ""}${steering}`;
}

/** A child that is blocked or in error, as the parent reads it. */
function noticeText({ child, verdict, notice, note }: Settled): string {
	const said = note ? `\nHost said: ${clip(note, 300)}` : "";
	const file = verdict.sessionFile ? `\nSession file: ${verdict.sessionFile}` : "";
	const head =
		notice === "blocked"
			? `blocked: ${child.name} needs a person`
			: `error: ${child.name} reported an error. Pi retries some errors, so it is still watched, and it fails if it stays in error without working`;
	return `${head}${said}${file}${steeringText(verdict.steering)}`;
}

const reply = (text: string, details: Details, isError?: boolean) => ({
	content: [{ type: "text" as const, text }],
	// A snapshot, because the children change after the result is recorded.
	details: structuredClone(details),
	isError,
});

export default function (pi: ExtensionAPI, overrides: Partial<Timing> = {}) {
	const host = detectHost();
	if (host !== "tui" && host !== "app") return;
	const timing = { ...DEFAULT_TIMING, ...overrides };
	const ops = hostOps(host);
	const children = new Map<string, Child>();
	/** The children being watched this round. A child has no monitor once its result is out. */
	const monitors = new Map<string, AbortController>();
	/** Results waiting out the batch window. */
	const settled = new Map<string, Settled>();
	let sessionId = "";
	let flushTimer: ReturnType<typeof setTimeout> | undefined;

	const live = () => [...children.values()].filter((child) => child.status !== "stopped");

	/** Record the child as it is now. Entries are snapshots, so later changes do not rewrite them. */
	const persist = (event: ChildEntry["event"], child: Child) => {
		pi.appendEntry<ChildEntry>(CHILD_ENTRY, { event, child: { ...structuredClone(child), hostNote: undefined } });
	};

	/**
	 * Keep the watcher's list current. The entries this session owns are its live non-outlive children. The ones
	 * other sessions of this process left running stay as they are. The first entry starts the watcher, and one
	 * watcher serves every runtime.
	 */
	const syncWatcher = () => {
		const file = watchStateFile();
		const previous = readWatchState(file);
		const watcher = previous?.watcher;
		const watched = watcher !== undefined && isAlive(watcher);
		const others = watched ? (previous?.children ?? []).filter((entry) => entry.session !== sessionId) : [];
		const mine = live()
			.filter((child) => !child.outlive && (child.address !== undefined || child.tabId !== undefined))
			.map(({ host, name, address, tabId, paneId }) => ({ host, name, address, tabId, paneId, session: sessionId }));
		const all = [...others, ...mine];
		if (all.length === 0) {
			rmSync(file, { force: true });
			return;
		}
		writeWatchState(file, { watcher: watched ? watcher : undefined, children: all });
		if (!watched) writeWatchState(file, { watcher: spawnWatcher(file), children: all });
	};

	const where = (child: Child) =>
		child.host === "app" ? `App terminal ${child.address}` : `Herdr tab ${child.tabId}, pane ${child.paneId}`;

	const judge = (child: Child): Verdict => {
		const verdict = checkSession(child.sessionDir, child.host, child.steers);
		if (child.status === "stopped") return verdict;
		// A starting child has no session file yet. That is not a failure.
		if (verdict.noSession) return { status: "pending", noSession: true, steering: verdict.steering };
		// A steer is not in the file until the child takes it in. Until then the reply in it is the last round's.
		const recorded = verdict.steering.filter((message) => message.source === "parent").length;
		return recorded < child.steers.length ? { status: "pending", steering: verdict.steering, sessionFile: verdict.sessionFile } : verdict;
	};

	/** Send everything that settled in the window as one message. A follow-up, so a busy parent finishes first. */
	const flush = () => {
		flushTimer = undefined;
		const batch = [...settled.values()];
		settled.clear();
		if (batch.length === 0) return;
		const report = batch.map((item) => (item.notice ? noticeText(item) : resultText(item.child, item.verdict, batch.length))).join("\n\n---\n\n");
		pi.sendMessage<Delivered>(
			{
				customType: RESULT_MESSAGE,
				content: `Subagent report (automatic, not from the user):\n\n${report}`,
				display: true,
				details: { results: batch.map(({ child, verdict, notice }) => ({ child, verdict: withoutReply(verdict), ...(notice ? { notice } : {}) })) },
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		for (const { child, notice } of batch) {
			const current = children.get(child.name);
			// A steer since the child settled began a new round, whose result is still to come. A new child may hold the name.
			if (!current || current.sessionDir !== child.sessionDir || current.round !== child.round) continue;
			if (notice) {
				persist("notice", current);
				continue;
			}
			current.delivered = true;
			if (current.status !== "stopped") current.status = child.status;
			persist("result", current);
		}
	};

	const queue = (name: string, item: Settled) => {
		settled.set(name, item);
		if (!flushTimer) {
			flushTimer = setTimeout(flush, timing.batchMs);
			flushTimer.unref();
		}
	};

	/** The child has a result. It goes out with whatever else settles in the window. */
	const settle = (child: Child, verdict: Verdict) => {
		if (verdict.status === "pending") return;
		monitors.delete(child.name);
		child.status = verdict.status;
		child.notice = undefined;
		queue(child.name, { child: structuredClone(child), verdict });
	};

	/** The child is blocked or in error, and the monitor keeps watching it. */
	const notify = (child: Child, notice: Notice, note: string | undefined, verdict: Verdict) => {
		child.notice = notice;
		queue(child.name, { child: structuredClone(child), verdict, notice, note });
	};

	/** The child works again, so a notice not yet sent is stale and the next stop is a new episode. */
	const resume = (child: Child) => {
		child.notice = undefined;
		settled.delete(child.name);
		persist("notice", child);
	};

	/**
	 * The child's program is over: it exited, or the host no longer has it. A result the parent still lacks goes out
	 * like any other. Then the child is stopped and what the host holds for it is removed.
	 */
	const leave = (child: Child, verdict: Verdict) => {
		disarm(child.name);
		child.notice = undefined;
		const report = !child.delivered;
		if (report) {
			child.status = verdict.status;
			queue(child.name, { child: structuredClone(child), verdict });
		}
		child.status = "stopped";
		// A report not yet sent is recorded when it goes out, so a reload before that tells the parent again.
		if (!report) persist("stop", child);
		syncWatcher();
		return cleanupChild(child, true);
	};

	const arm = (child: Child) => {
		const controller = new AbortController();
		monitors.set(child.name, controller);
		void watchChild({
			child,
			ops,
			cycleMs: timing.cycleMs,
			signal: controller.signal,
			notice: child.notice,
			judge: () => judge(child),
			onNote: (note) => {
				child.hostNote = note;
			},
			onNotice: (notice, note, verdict) => notify(child, notice, note, verdict),
			onWorking: () => resume(child),
			onSettled: (verdict) => settle(child, verdict),
			onGone: (verdict) => void leave(child, verdict),
		});
	};

	const disarm = (name: string) => {
		monitors.get(name)?.abort();
		monitors.delete(name);
	};

	/** Stop every monitor and drop what was waiting to be sent. The children are left alone. */
	const quiet = () => {
		for (const controller of monitors.values()) controller.abort();
		monitors.clear();
		settled.clear();
	};

	const start = async (params: Params, cwd: string, signal: AbortSignal | undefined) => {
		const name = need(params.name, "name", "start");
		if (!NAME_PATTERN.test(name)) {
			throw new Error(`invalid name "${name}": use a-z, 0-9, _ or -, up to 32 characters, starting with a letter or digit`);
		}
		if (host === "tui" && !/^[a-z]/.test(name)) throw new Error(`invalid name "${name}": Herdr agent names must start with a letter`);
		if (live().some((child) => child.name === name)) throw new Error(`a child named "${name}" is already running in this session`);
		const task = need(params.task, "task", "start");
		const model = need(params.model, "model", "start");
		const thinking = need(params.thinking, "thinking", "start");
		if (!params.profiles) throw new Error("start requires profiles (use [] for no tools)");

		const dir = resolve(cwd, expandHome(params.cwd ?? "."));
		const agent = agentDir();
		const file = loadProfileFile(agent);
		const { tools, extensions: profileExtensions } = resolveProfiles(file, params.profiles, agent);
		const extensions = unique([
			...resolvePaths(file.childExtensions ?? [], agent, "extension"),
			...profileExtensions,
			...resolvePaths(params.extensions ?? [], dir, "extension"),
		]);
		const skills = resolvePaths(params.skills ?? [], dir, "skill");

		// The child's session is its result, so it lives under the agent dir, grouped by the parent session, and nothing deletes it.
		const sessionsDir = join(agent, "subagents", sessionId);
		mkdirSync(sessionsDir, { recursive: true });
		const sessionDir = mkdtempSync(join(sessionsDir, `${name}-`));
		const child: Child = {
			host,
			name,
			cwd: dir,
			sessionDir,
			outlive: params.outlive ?? false,
			tools,
			status: "pending",
			steers: [],
			round: 0,
			delivered: false,
		};
		const previous = children.get(name);
		children.set(name, child);
		try {
			await ops.start({
				name,
				cwd: dir,
				task,
				outlive: child.outlive,
				retryMs: timing.retryMs,
				signal,
				piArgs: buildPiArgs({ model, thinking, name, sessionDir, tools, extensions, skills }),
				onCreated: (ref) => {
					Object.assign(child, ref);
					syncWatcher();
				},
			});
		} catch (error) {
			// A stopped child that held the name keeps its record.
			if (previous) children.set(name, previous);
			else children.delete(name);
			// An empty session dir has nothing to keep. One that holds a partial session stays.
			try {
				rmdirSync(sessionDir);
			} catch {
				// Not empty or already gone. Either way the start error is the one to report.
			}
			syncWatcher();
			throw error;
		}
		persist("start", child);
		arm(child);
		return reply(
			`Started "${name}" on ${where(child)}. Tools: ${tools.join(",") || "none"}. Session dir: ${sessionDir}. Its result will arrive as a subagent-result message; do not poll.`,
			{ action: "start", child },
		);
	};

	const find = (name: string | undefined, action: string): Child => {
		const key = need(name, "name", action);
		const child = children.get(key);
		if (!child) throw new Error(`no child named "${key}" in this session. Known: ${[...children.keys()].join(", ") || "none"}`);
		return child;
	};

	const result = (params: Params) => {
		const child = find(params.name, "result");
		const verdict = judge(child);
		const stopped = child.status === "stopped";
		if (!stopped) child.status = verdict.status;
		// The parent has a settled result now, so it is not sent again. A stopped child has a report to cancel only while one is queued.
		if (verdict.status !== "pending" && !child.delivered && (!stopped || settled.has(child.name))) {
			child.delivered = true;
			child.notice = undefined;
			disarm(child.name);
			settled.delete(child.name);
			persist("result", child);
		}
		const details: Details = { action: "result", child, verdict: withoutReply(verdict) };
		if (verdict.status !== "pending") return reply(resultText(child, verdict), details, verdict.status === "failed");
		if (stopped) return reply(`stopped: ${child.name} ended without a final reply.${steeringText(verdict.steering)}`, details);
		const note = child.hostNote ? ` Host said: ${clip(child.hostNote, 300)}.` : "";
		const state =
			child.notice === "blocked"
				? "is blocked and needs a person"
				: child.notice === "error"
					? "reported an error and may recover"
					: "is still working";
		return reply(
			`pending: ${child.name} ${state}.${verdict.noSession ? " It has no session file yet." : ""}${note} Its result arrives as a subagent-result message; do not poll.${steeringText(verdict.steering)}`,
			details,
		);
	};

	const steer = async (params: Params) => {
		const child = find(params.name, "steer");
		const message = need(params.message, "message", "steer");
		if (child.status === "stopped") throw new Error(`"${child.name}" is stopped`);
		await ops.steer(child, message);
		child.steers.push(message);
		child.round += 1;
		child.delivered = false;
		child.status = "pending";
		child.notice = undefined;
		child.hostNote = undefined;
		persist("steer", child);
		// A steer starts a new round, so the monitor starts over: no pause carried over, no episode, nothing reported yet.
		disarm(child.name);
		arm(child);
		return reply(`Sent to "${child.name}". Its next result will arrive as a subagent-result message; do not poll.`, { action: "steer", child });
	};

	const stopChild = async (child: Child): Promise<string[]> => {
		disarm(child.name);
		settled.delete(child.name);
		const warnings = await cleanupChild(child);
		child.status = "stopped";
		persist("stop", child);
		syncWatcher();
		return warnings;
	};

	const stop = async (params: Params) => {
		const child = find(params.name, "stop");
		if (child.status === "stopped") return reply(`"${child.name}" is already stopped. Session dir: ${child.sessionDir}`, { action: "stop", child });
		const warnings = await stopChild(child);
		const problems = warnings.length > 0 ? `\nCleanup problems:\n${warnings.map((warning) => `- ${warning}`).join("\n")}` : "";
		return reply(`Stopped "${child.name}". Session dir kept: ${child.sessionDir}${problems}`, { action: "stop", child });
	};

	const list = (params: Params) => {
		const all = [...children.values()];
		if (all.length === 0) return reply("No subagents started in this session.", { action: "list", children: [] });
		const shown = params.all ? all : live();
		if (shown.length === 0) return reply(`No running subagents (${all.length} stopped; list with all: true).`, { action: "list", children: [] });
		const lines = shown.map((child) => {
			const note = child.status === "pending" && child.hostNote ? `, host said: ${clip(child.hostNote, 300)}` : "";
			return `- ${child.name}: ${child.status}, ${where(child)}, tools: ${child.tools.join(",") || "none"}, outlive: ${child.outlive}, session dir: ${child.sessionDir}${note}`;
		});
		return reply(lines.join("\n"), { action: "list", children: shown });
	};

	pi.registerTool(
		defineTool<typeof parameters, Details>({
			name: "subagent",
			label: "Subagent",
			description: DESCRIPTION,
			promptSnippet: "Start, steer, and stop visible child Pi agents; their results arrive as messages",
			parameters,
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				sessionId = ctx.sessionManager.getSessionId();
				switch (params.action) {
					case "start":
						return start(params, ctx.cwd, signal);
					case "result":
						return result(params);
					case "steer":
						return steer(params);
					case "stop":
						return stop(params);
					case "list":
						return list(params);
				}
			},
		}),
	);

	// The session file is the source of truth: rebuild the children from it, whatever started this runtime.
	// A child the host no longer has is judged once from its session file, delivered if the parent lacks it, and
	// stopped. A child whose result came in while no monitor ran is delivered now, once. The others get a monitor.
	pi.on("session_start", async (_event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		for (const child of restoreChildren(ctx.sessionManager.getEntries())) {
			if (child.host === host) children.set(child.name, child);
		}
		const candidates = live();
		const reasons = await Promise.all(candidates.map((child) => ops.gone(child)));
		const cleanups: Array<Promise<unknown>> = [];
		for (const [index, child] of candidates.entries()) {
			const reason = reasons[index];
			if (reason !== undefined) {
				const verdict = judge(child);
				cleanups.push(leave(child, verdict.status === "pending" ? failedWith(verdict, `gone (${reason})`) : verdict));
				continue;
			}
			if (child.delivered) continue;
			const verdict = judge(child);
			if (verdict.status === "pending") arm(child);
			else settle(child, verdict);
		}
		await Promise.all(cleanups);
		syncWatcher();
	});

	// A reload and a switch to another session keep the children running: the next session_start adopts
	// them, and the watcher's list still covers them if Pi dies first. Only a quit ends them.
	pi.on("session_shutdown", async (event) => {
		quiet();
		if (event.reason !== "quit") return;
		const file = watchStateFile();
		const previous = readWatchState(file);
		const watcher = previous?.watcher;
		// Children other sessions of this process left running are on the watcher's list, if its watcher is alive.
		const others = watcher !== undefined && isAlive(watcher) ? (previous?.children ?? []).filter((entry) => entry.session !== sessionId) : [];
		await Promise.all([...live().filter((child) => !child.outlive).map(stopChild), ...others.map((entry) => cleanupChild(entry))]);
		rmSync(file, { force: true });
	});
}
