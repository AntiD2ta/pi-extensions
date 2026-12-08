import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import { clip, errorMessage, isRecord } from "./util.ts";

export type Host = "tui" | "app";

/** What it takes to find a child again and clean it up. */
export interface ChildRef {
	host: Host;
	/** The name the model gave it, which the TUI tab shows. */
	name: string;
	/** The name the host knows it by: the model's name and a random suffix, so no other child's name matches it. */
	hostName: string;
	/** App terminal address. */
	address?: string;
	/** TUI tab and pane ids. */
	tabId?: string;
	paneId?: string;
	/** The Herdr workspace the child's tab was made in, where a tab whose id was never saved is looked for. */
	workspaceId?: string;
}

interface ExecResult {
	code: number | null;
	stdout: string;
	stderr: string;
	/** Set when the command could not run or was killed. */
	error?: string;
}

interface ExecOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

interface StartInput {
	name: string;
	hostName: string;
	cwd: string;
	piArgs: string[];
	/** The text to type into the child as its task. */
	task: string;
	outlive: boolean;
	/** The Herdr workspace to make the tab in. */
	workspaceId?: string;
	/** The TUI's pause before it asks again to start an agent in a pane whose shell is not ready. */
	retryMs: number;
	signal?: AbortSignal;
	/** Called as soon as the host holds something for the child, before the child is ready. */
	onCreated(ref: ChildRef): void;
}

interface HostWait {
	/** The host's own wait ran out of time. */
	timedOut: boolean;
	/** What the host reported, in its own words. */
	note?: string;
	/** The status the host reported: idle, working, blocked, done or error. A host that cannot classify the child reports none. */
	status?: string;
	/** How the child's process ended, when the host says it did. */
	exited?: string;
	/** The wait command itself failed. */
	error?: string;
}

export interface HostOps {
	/** The workspace a new child is made in: the one Pi runs in. Only Herdr has workspaces. */
	workspace(): string | undefined;
	/** Start the child. Returns what the host could not do that the start can do without. */
	start(input: StartInput): Promise<string[]>;
	/**
	 * Why the host no longer has the child, when it says so. Undefined when it still has it, and when the host says
	 * nothing sure: a command that could not run or failed for another reason.
	 */
	gone(child: ChildRef, signal?: AbortSignal): Promise<string | undefined>;
	/** The host can wait for a stopped child to work again, so a stopped child needs no polling. */
	canWaitForWork: boolean;
	/**
	 * The status the host reports for the child now, when it can be asked at once. A host that cannot has no such call.
	 * Undefined means unknown: the probe failed or said nothing, which is never "not working".
	 */
	status?(child: ChildRef, signal?: AbortSignal): Promise<string | undefined>;
	/** Wait until the child stops working, or, with `forWork`, until it starts working again. */
	wait(child: ChildRef, timeoutSec: number, signal?: AbortSignal, forWork?: boolean): Promise<HostWait>;
	steer(child: ChildRef, message: string): Promise<void>;
	/**
	 * End the child, unless the host already says it is gone, and remove what the host holds for it. What was
	 * already done is no problem. Returns what went wrong, which is empty once the child is removed. Never throws.
	 * `proceed` is asked before each command: a caller that has been replaced says no, and nothing more is run.
	 */
	cleanup(child: ChildRef, gone?: boolean, proceed?: () => boolean): Promise<string[]>;
	/** The commands that do by hand what `cleanup` does, for a person to run when it cannot. */
	manualCleanup(child: ChildRef): string;
}

const AGENT_START_TIMEOUT_MS = 120_000;
/** Tries at `herdr agent start` while the new pane's shell is not ready. */
const AGENT_START_ATTEMPTS = 5;
const CLEANUP_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 250;
/** How long a command that outlasted its timeout is given to end on SIGTERM before it is killed outright. */
const KILL_GRACE_MS = 2_000;

/** T3 first (it has its own delegation), then the TUI, which may run inside an App terminal. */
export function detectHost(env: NodeJS.ProcessEnv = process.env): Host | "t3" | undefined {
	if (env.T3CODE_THREAD_ID) return "t3";
	if (env.HERDR_ENV === "1" && env.HERDR_PANE_ID) return "tui";
	if (env.HC_TERMINAL_ID) return "app";
	return undefined;
}

/** The commands an abort has told to end, until they have exited. */
const ending = new Set<ChildProcess>();

/**
 * Kill outright the commands that an abort told to end and that still run. The kill that follows the request comes after a pause,
 * and Pi may be gone by then, so a quit does it now.
 */
export function killEnding(): void {
	for (const proc of ending) proc.kill("SIGKILL");
}

export function exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let proc: ChildProcessByStdio<null, Readable, Readable>;
		try {
			proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal: options.signal });
		} catch (error) {
			// An argument that cannot be passed, such as one with a NUL byte, throws here: it is a command that could not run.
			resolve({ code: null, stdout, stderr, error: errorMessage(error) });
			return;
		}
		proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		const timers: NodeJS.Timeout[] = [];
		const finish = (code: number | null, error?: string) => {
			for (const timer of timers) clearTimeout(timer);
			proc.stdout.destroy();
			proc.stderr.destroy();
			resolve({ code, stdout, stderr, error });
		};
		const killedBy = (signal: NodeJS.Signals | null) => (signal ? `killed by ${signal}` : undefined);
		if (options.timeoutMs !== undefined) {
			// A command that outlasts its timeout is told to end, and killed when it ignores that: `exec` answers whatever it does.
			timers.push(
				setTimeout(() => {
					proc.kill("SIGTERM");
					timers.push(
						setTimeout(() => {
							proc.kill("SIGKILL");
							finish(null, killedBy("SIGKILL"));
						}, KILL_GRACE_MS),
					);
				}, options.timeoutMs),
			);
		}
		proc.on("error", (error) => {
			finish(null, error.message);
			// An abort has asked the command to end with SIGTERM, as a timeout does, and one that ignores it is killed outright all the same.
			if (proc.pid === undefined) return;
			ending.add(proc);
			proc.once("exit", () => ending.delete(proc));
			setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS).unref();
		});
		proc.on("close", (code, signal) => finish(code, killedBy(signal)));
		// A descendant that keeps the pipes open would hold `close` back. Give output a moment to drain, then go.
		proc.on("exit", (code, signal) => setTimeout(() => finish(code, killedBy(signal)), EXIT_GRACE_MS).unref());
	});
}

const hc = (args: string[], options?: ExecOptions) => exec("hc", args, options);
const herdr = (args: string[], options?: ExecOptions) => exec(process.env.HERDR_BIN_PATH || "herdr", args, options);

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function field(value: unknown, ...path: string[]): unknown {
	return path.reduce<unknown>((current, key) => (isRecord(current) ? current[key] : undefined), value);
}

/** hc reports a status as `status`, or as `status.state`. */
function hcStatus(answer: unknown): string | undefined {
	const status = field(answer, "status");
	const state = typeof status === "string" ? status : field(status, "state");
	return typeof state === "string" ? state : undefined;
}

/** herdr reports an agent's status at `result.agent.agent_status`. Its `unknown` says an agent is there that it cannot classify: no status at all. */
function herdrStatus(answer: unknown): string | undefined {
	const status = field(answer, "result", "agent", "agent_status");
	return typeof status === "string" && status !== "unknown" ? status : undefined;
}

/** How hc says the terminal's program ended. */
function exitOf(answer: unknown): string | undefined {
	const code = field(answer, "exit_code");
	const signal = field(answer, "signal");
	if (typeof code === "number") return `exited with code ${code}`;
	if (typeof signal === "string" && signal !== "") return `was killed by signal ${signal}`;
	return field(answer, "reason") === "exit" ? "exited" : undefined;
}

/** What a command said, in its own words. */
const said = (result: ExecResult) => result.stderr.trim() || result.stdout.trim() || result.error || `exit ${result.code}`;

function failure(what: string, result: ExecResult): Error {
	return new Error(`${what} failed: ${said(result)}`);
}

/**
 * Whether a command failed because what it names does not exist. Only the host's own answer says so, and each host says it
 * its own way, so one's is no answer from the other. A command that succeeded says no, and so do words that merely say "not
 * found", like a shell's "command not found".
 */
const hcMissing = (result: ExecResult) => result.code === 3;

/** herdr has no exit code of its own for it: its JSON error carries a code. */
function herdrMissing(result: ExecResult): boolean {
	const code = field(parseJson(result.stderr.trim()) ?? parseJson(result.stdout.trim()), "error", "code");
	return result.code !== 0 && (code === "agent_not_found" || code === "tab_not_found");
}

/** What a cleanup says when it was stopped before it was done. */
const REPLACED = "stopped before it was done: another guardian has the child now";

/** Run the cleanup commands in order, until `proceed` says no. A command that finds nothing to clean is no problem. */
async function runCleanup(steps: Array<[string, () => Promise<ExecResult>]>, missing: (result: ExecResult) => boolean, proceed: () => boolean): Promise<string[]> {
	const warnings: string[] = [];
	for (const [what, step] of steps) {
		if (!proceed()) break;
		const done = await step();
		if (done.code !== 0 && !missing(done)) warnings.push(failure(what, done).message);
	}
	return warnings;
}

/** A command as a person types it. */
const command = (bin: string, args: string[]) => [bin, ...args].join(" ");

/** A start that failed after the host had made something that its rollback could not remove. Its message is the start's own. */
export class RollbackFailed extends Error {
	readonly ref: ChildRef;
	/** What the rollback could not do. */
	readonly warnings: string[];

	constructor(error: Error, ref: ChildRef, warnings: string[]) {
		super(error.message);
		this.ref = ref;
		this.warnings = warnings;
	}
}

/** Remove what a failed start made, and fail with the start's error. What cannot be removed is reported, not forgotten. */
async function rollback(ops: HostOps, ref: ChildRef, error: Error, gone = false): Promise<never> {
	const warnings = await ops.cleanup(ref, gone);
	throw warnings.length > 0 ? new RollbackFailed(error, ref, warnings) : error;
}

/** Tell the extension what the host made. A start it cannot take on, because no guardian can serve the child, fails, and what the host made is removed. */
async function announce(ops: HostOps, ref: ChildRef, onCreated: (ref: ChildRef) => void, gone = false): Promise<void> {
	try {
		onCreated(ref);
	} catch (error) {
		return rollback(ops, ref, error instanceof Error ? error : new Error(String(error)), gone);
	}
}

/** An App child is found by its terminal address. Only a start that got no address falls back to its name. */
const terminal = (child: ChildRef) => child.address ?? child.hostName;

/** The arguments of the commands that end an App child and remove its terminal. The cleanup runs them, and a person is told them. */
const killTerminal = (child: ChildRef) => ["kill", terminal(child)];
const removeTerminal = (child: ChildRef) => ["rm", terminal(child)];

const appOps: HostOps = {
	workspace: () => undefined,

	async start({ name, hostName, cwd, piArgs, task, outlive, onCreated }) {
		const result = await hc(["run", "--bg", "--json", "--name", hostName, "--cwd", cwd, "--no-notify", ...(outlive ? ["--outlive-parent"] : []), "--", "pi", ...piArgs, task]);
		if (result.code !== 0) throw failure("hc run", result);
		const address = field(parseJson(result.stdout), "address");
		// Nothing came back to find it by, so end and remove whatever may have started under its name.
		if (typeof address !== "string") return rollback(appOps, { host: "app", name, hostName }, new Error(`hc run returned no address: ${result.stdout.trim()}`));
		await announce(appOps, { host: "app", name, hostName, address }, onCreated);
		return [];
	},

	async gone(child, signal) {
		const result = await hc(["get", terminal(child), "--json"], { timeoutMs: PROBE_TIMEOUT_MS, signal });
		if (result.code === 0) {
			const state = field(parseJson(result.stdout), "state");
			return typeof state === "string" && state !== "live" ? `the terminal is ${state}` : undefined;
		}
		return hcMissing(result) ? said(result) : undefined;
	},

	// hc only waits for a stop, so a stopped child is asked about again after a pause.
	canWaitForWork: false,

	async wait(child, timeoutSec, signal) {
		const result = await hc(["wait", terminal(child), "--json", "--timeout", String(timeoutSec)], { signal });
		const answer = parseJson(result.stdout);
		const reason = field(answer, "reason");
		const status = field(answer, "status");
		if (typeof reason !== "string" && result.code !== 0) return { timedOut: false, error: failure("hc wait", result).message };
		const note = [typeof reason === "string" ? `reason ${reason}` : "", typeof status === "string" ? `status ${status}` : ""].filter(Boolean).join(", ");
		return { timedOut: reason === "timeout", note, status: hcStatus(answer), exited: exitOf(answer) };
	},

	async steer(child, message) {
		const result = await hc(["send", terminal(child), message]);
		if (result.code !== 0) throw failure("hc send", result);
	},

	async cleanup(child, gone = false, proceed = () => true) {
		const options = { timeoutMs: CLEANUP_TIMEOUT_MS };
		const steps: Array<[string, () => Promise<ExecResult>]> = [];
		if (!gone) steps.push(["hc kill", () => hc(killTerminal(child), options)]);
		steps.push(["hc rm", () => hc(removeTerminal(child), options)]);
		const warnings = await runCleanup(steps, hcMissing, proceed);
		return proceed() ? warnings : [...warnings, REPLACED];
	},

	manualCleanup: (child) => `${command("hc", killTerminal(child))}, then ${command("hc", removeTerminal(child))}`,
};

const agentGet = (child: ChildRef, signal?: AbortSignal) => herdr(["agent", "get", child.hostName], { timeoutMs: PROBE_TIMEOUT_MS, signal });

/** Tabs are made in a workspace, and looked for in the one they were made in. */
const workspaceArgs = (workspaceId?: string) => (workspaceId ? ["--workspace", workspaceId] : []);

/** The arguments of the commands that end a TUI child and remove its tab. The cleanup runs them, and a person is told them. */
const sendKeys = (child: ChildRef) => ["agent", "send-keys", child.hostName, "ctrl+d"];
const listTabs = (child: ChildRef) => ["tab", "list", ...workspaceArgs(child.workspaceId)];
const closeTab = (tabId: string) => ["tab", "close", tabId];

/**
 * The tabs a `herdr tab list` answer shows with this label: the host name is the label a child's tab is made with, so no
 * other child's has it. Undefined when the answer holds no list of tabs, or a row that cannot be read as a tab with an id and a
 * label, an empty one included, because that row may be this child's: the answer says nothing sure about it.
 */
function tabsLabelled(stdout: string, label: string): string[] | undefined {
	const tabs = field(parseJson(stdout), "result", "tabs");
	if (!Array.isArray(tabs)) return undefined;
	const found: string[] = [];
	for (const tab of tabs) {
		const id = field(tab, "tab_id");
		const name = field(tab, "label");
		if (typeof id !== "string" || id === "" || typeof name !== "string" || name === "") return undefined;
		if (name === label) found.push(id);
	}
	return found;
}

const tuiOps: HostOps = {
	workspace: () => process.env.HERDR_WORKSPACE_ID || undefined,

	async start({ name, hostName, cwd, piArgs, task, retryMs, workspaceId, signal, onCreated }) {
		// The tab is labelled with the host name, which only this child has, so that a guardian can find a tab whose id never reached it.
		const tab = await herdr(["tab", "create", ...workspaceArgs(workspaceId), "--cwd", cwd, "--label", hostName, "--no-focus"]);
		if (tab.code !== 0) throw failure("herdr tab create", tab);
		const created = parseJson(tab.stdout);
		const tabId = field(created, "result", "tab", "tab_id");
		const paneId = field(created, "result", "root_pane", "pane_id");
		// The tab is in the workspace the host says, which is the one asked for, or else the host's own choice.
		const made = field(created, "result", "tab", "workspace_id");
		// What the host made is saved before anything uses it, so that a Pi that dies from here on leaves nothing it cannot find.
		const ref: ChildRef = {
			host: "tui",
			name,
			hostName,
			workspaceId: typeof made === "string" && made !== "" ? made : workspaceId,
			tabId: typeof tabId === "string" ? tabId : undefined,
			paneId: typeof paneId === "string" ? paneId : undefined,
		};
		await announce(tuiOps, ref, onCreated, true);
		if (typeof tabId !== "string" || typeof paneId !== "string") {
			const unusable = new Error(`herdr tab create returned no tab and pane ids: ${tab.stdout.trim()}`);
			// A tab that was made and cannot be used is closed, whatever else the answer lacks.
			if (typeof tabId === "string") return rollback(tuiOps, ref, unusable, true);
			throw unusable;
		}
		// The id is saved, so the tab no longer needs the label that only a guardian that never got it looks for: it takes the name the person knows.
		// A name is cosmetic, so a host that does not answer in time costs the start no more than one that refuses.
		const renamed = await herdr(["tab", "rename", tabId, name], { signal, timeoutMs: PROBE_TIMEOUT_MS });
		const warnings = renamed.code === 0 ? [] : [`the tab keeps the label ${hostName}: ${failure("herdr tab rename", renamed).message}`];
		try {
			const args = ["agent", "start", hostName, "--kind", "pi", "--pane", paneId, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", ...piArgs];
			let started = await herdr(args, { signal });
			// herdr says agent_pane_busy while a new pane's shell is not ready. A start that succeeded is never asked again.
			for (let attempt = 1; attempt < AGENT_START_ATTEMPTS && started.code !== 0 && /agent_pane_busy/.test(`${started.stderr}\n${started.stdout}`); attempt++) {
				await sleep(retryMs, undefined, { signal });
				started = await herdr(args, { signal });
			}
			if (started.code !== 0) throw failure("herdr agent start", started);
			const prompted = await herdr(["agent", "prompt", hostName, task]);
			if (prompted.code !== 0) throw failure("herdr agent prompt", prompted);
		} catch (error) {
			return rollback(tuiOps, ref, error instanceof Error ? error : new Error(String(error)), true);
		}
		return warnings;
	},

	async gone(child, signal) {
		const result = await agentGet(child, signal);
		return herdrMissing(result) ? said(result) : undefined;
	},

	canWaitForWork: true,

	// A probe that fails, or answers without a status, is unknown: it never says the agent is not working.
	async status(child, signal) {
		const result = await agentGet(child, signal);
		return result.code === 0 ? herdrStatus(parseJson(result.stdout)) : undefined;
	},

	async wait(child, timeoutSec, signal, forWork = false) {
		const result = await herdr(
			["agent", "wait", child.hostName, ...(forWork ? ["--until", "working"] : []), "--timeout", String(Math.round(timeoutSec * 1000))],
			{ signal },
		);
		if (result.code === 0) return { timedOut: false, note: result.stdout.trim(), status: herdrStatus(parseJson(result.stdout)) };
		if (/time[d _-]*out/i.test(`${result.stdout}\n${result.stderr}`)) return { timedOut: true };
		return { timedOut: false, error: failure("herdr agent wait", result).message };
	},

	async steer(child, message) {
		const result = await herdr(["agent", "prompt", child.hostName, message]);
		if (result.code !== 0) throw failure("herdr agent prompt", result);
	},

	async cleanup(child, gone = false, proceed = () => true) {
		const options = { timeoutMs: CLEANUP_TIMEOUT_MS };
		const { tabId } = child;
		const steps: Array<[string, () => Promise<ExecResult>]> = [];
		if (!gone) steps.push(["herdr agent send-keys", () => herdr(sendKeys(child), options)]);
		// A tab whose id never reached anyone is found by its label.
		const found: string[] = [];
		if (!tabId) {
			steps.push([
				"herdr tab list",
				async () => {
					const listed = await herdr(listTabs(child), options);
					if (listed.code !== 0) return listed;
					const labelled = tabsLabelled(listed.stdout, child.hostName);
					// An answer that holds no list of tabs, or a row it cannot read, says nothing about this one: it is no proof that there is none.
					if (!labelled) return { ...listed, code: 1, stderr: `its answer could not be read: ${clip(listed.stdout.trim(), 200)}` };
					found.push(...labelled);
					return listed;
				},
			]);
		}
		const warnings = await runCleanup(steps, herdrMissing, proceed);
		const closings = (tabId ? [tabId] : found).map((tab): [string, () => Promise<ExecResult>] => ["herdr tab close", () => herdr(closeTab(tab), options)]);
		const all = [...warnings, ...(await runCleanup(closings, herdrMissing, proceed))];
		return proceed() ? all : [...all, REPLACED];
	},

	manualCleanup(child) {
		const close = child.tabId ? command("herdr", closeTab(child.tabId)) : `${command("herdr", listTabs(child))}, then ${command("herdr", closeTab("<tab id>"))} for the tab labelled ${child.hostName}`;
		return `${command("herdr", sendKeys(child))}, then ${close}`;
	},
};

export function hostOps(host: Host): HostOps {
	return host === "app" ? appOps : tuiOps;
}
