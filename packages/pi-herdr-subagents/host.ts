import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { isRecord } from "./util.ts";

export type Host = "tui" | "app";

/** What it takes to find a child again and clean it up. */
export interface ChildRef {
	host: Host;
	name: string;
	/** App terminal address. */
	address?: string;
	/** TUI tab and pane ids. */
	tabId?: string;
	paneId?: string;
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
	cwd: string;
	piArgs: string[];
	task: string;
	outlive: boolean;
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
	/** The status the host reported: idle, working, blocked, done, error or unknown. */
	status?: string;
	/** How the child's process ended, when the host says it did. */
	exited?: string;
	/** The wait command itself failed. */
	error?: string;
}

export interface HostOps {
	start(input: StartInput): Promise<void>;
	/**
	 * Why the host no longer has the child, when it says so. Undefined when it still has it, and when the host says
	 * nothing sure: a command that could not run or failed for another reason.
	 */
	gone(child: ChildRef): Promise<string | undefined>;
	/** The host can wait for a stopped child to work again, so a stopped child needs no polling. */
	canWaitForWork: boolean;
	/** Wait until the child stops working, or, with `forWork`, until it starts working again. */
	wait(child: ChildRef, timeoutSec: number, signal?: AbortSignal, forWork?: boolean): Promise<HostWait>;
	steer(child: ChildRef, message: string): Promise<void>;
}

const AGENT_START_TIMEOUT_MS = 120_000;
/** Tries at `herdr agent start` while the new pane's shell is not ready. */
const AGENT_START_ATTEMPTS = 5;
const CLEANUP_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 250;

/** T3 first (it has its own delegation), then the TUI, which may run inside an App terminal. */
export function detectHost(env: NodeJS.ProcessEnv = process.env): Host | "t3" | undefined {
	if (env.T3CODE_THREAD_ID) return "t3";
	if (env.HERDR_ENV === "1" && env.HERDR_PANE_ID) return "tui";
	if (env.HC_TERMINAL_ID) return "app";
	return undefined;
}

export function exec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		const proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal: options.signal, timeout: options.timeoutMs });
		proc.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		proc.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		const finish = (code: number | null, error?: string) => {
			proc.stdout.destroy();
			proc.stderr.destroy();
			resolve({ code, stdout, stderr, error });
		};
		const killedBy = (signal: NodeJS.Signals | null) => (signal ? `killed by ${signal}` : undefined);
		proc.on("error", (error) => finish(null, error.message));
		proc.on("close", (code, signal) => finish(code, killedBy(signal)));
		// A descendant that keeps the pipes open would hold `close` back. Give output a moment to drain, then go.
		proc.on("exit", (code, signal) => setTimeout(() => finish(code, killedBy(signal)), EXIT_GRACE_MS).unref());
	});
}

const hc = (args: string[], options?: ExecOptions) => exec("hc", args, options);
const herdr = (args: string[], options?: ExecOptions) => exec(process.env.HERDR_BIN_PATH || "herdr", args, options);

/** Text that starts with a dash would read as an option. */
const literal = (text: string) => (text.startsWith("-") ? ["--", text] : [text]);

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

const STATUSES = ["idle", "working", "blocked", "done", "error", "unknown"];

/** The first agent status in a host's JSON answer, wherever it sits. */
function findStatus(value: unknown): string | undefined {
	if (Array.isArray(value)) {
		for (const item of value) {
			const found = findStatus(item);
			if (found) return found;
		}
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	for (const key of ["status", "agent_status", "state"]) {
		const candidate = value[key];
		if (typeof candidate === "string" && STATUSES.includes(candidate.toLowerCase())) return candidate.toLowerCase();
	}
	for (const inner of Object.values(value)) {
		const found = findStatus(inner);
		if (found) return found;
	}
	return undefined;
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

/** Whether a command failed because what it names does not exist: hc exits 3 for that. A command that succeeded says no. */
const isMissing = ({ code, stderr, stdout }: ExecResult) => code !== 0 && (code === 3 || /not[ _-]?found/i.test(`${stderr}\n${stdout}`));

/** herdr says agent_pane_busy while a new pane's shell is not ready. A start that succeeded is never asked again. */
const isPaneBusy = ({ code, stderr, stdout }: ExecResult) => code !== 0 && /agent_pane_busy/.test(`${stderr}\n${stdout}`);

const appOps: HostOps = {
	async start({ name, cwd, piArgs, task, outlive, onCreated }) {
		const result = await hc(["run", "--bg", "--json", "--name", name, "--cwd", cwd, "--no-notify", ...(outlive ? ["--outlive-parent"] : []), "--", "pi", ...piArgs, ...literal(task)]);
		if (result.code !== 0) throw failure("hc run", result);
		const address = field(parseJson(result.stdout), "address");
		if (typeof address !== "string") {
			// Nothing came back to find it by, so end and remove whatever may have started under its name.
			await cleanupChild({ host: "app", name });
			throw new Error(`hc run returned no address: ${result.stdout.trim()}`);
		}
		onCreated({ host: "app", name, address });
	},

	async gone(child) {
		const result = await hc(["get", child.address ?? child.name, "--json"], { timeoutMs: PROBE_TIMEOUT_MS });
		if (result.code === 0) {
			const state = field(parseJson(result.stdout), "state");
			return typeof state === "string" && state !== "live" ? `the terminal is ${state}` : undefined;
		}
		return isMissing(result) ? said(result) : undefined;
	},

	// hc only waits for a stop, so a stopped child is asked about again after a pause.
	canWaitForWork: false,

	async wait(child, timeoutSec, signal) {
		const result = await hc(["wait", child.name, "--json", "--timeout", String(timeoutSec)], { signal });
		const answer = parseJson(result.stdout);
		const reason = field(answer, "reason");
		const status = field(answer, "status");
		if (typeof reason !== "string" && result.code !== 0) return { timedOut: false, error: failure("hc wait", result).message };
		const note = [typeof reason === "string" ? `reason ${reason}` : "", typeof status === "string" ? `status ${status}` : ""].filter(Boolean).join(", ");
		return { timedOut: reason === "timeout", note, status: findStatus(answer), exited: exitOf(answer) };
	},

	async steer(child, message) {
		const result = await hc(["send", child.name, ...literal(message)]);
		if (result.code !== 0) throw failure("hc send", result);
	},
};

const tuiOps: HostOps = {
	async start({ name, cwd, piArgs, task, retryMs, signal, onCreated }) {
		const workspace = process.env.HERDR_WORKSPACE_ID;
		const tab = await herdr(["tab", "create", ...(workspace ? ["--workspace", workspace] : []), "--cwd", cwd, "--label", name, "--no-focus"]);
		if (tab.code !== 0) throw failure("herdr tab create", tab);
		const created = parseJson(tab.stdout);
		const tabId = field(created, "result", "tab", "tab_id");
		const paneId = field(created, "result", "root_pane", "pane_id");
		if (typeof tabId !== "string" || typeof paneId !== "string") {
			throw new Error(`herdr tab create returned no tab and pane ids: ${tab.stdout.trim()}`);
		}
		onCreated({ host: "tui", name, tabId, paneId });
		try {
			const args = ["agent", "start", name, "--kind", "pi", "--pane", paneId, "--timeout", String(AGENT_START_TIMEOUT_MS), "--", ...piArgs];
			let started = await herdr(args, { signal });
			for (let attempt = 1; attempt < AGENT_START_ATTEMPTS && isPaneBusy(started); attempt++) {
				await sleep(retryMs, undefined, { signal });
				started = await herdr(args, { signal });
			}
			if (started.code !== 0) throw failure("herdr agent start", started);
			const prompted = await herdr(["agent", "prompt", name, ...literal(task)]);
			if (prompted.code !== 0) throw failure("herdr agent prompt", prompted);
		} catch (error) {
			await herdr(["tab", "close", tabId]);
			throw error;
		}
	},

	async gone(child) {
		const result = await herdr(["agent", "get", child.name], { timeoutMs: PROBE_TIMEOUT_MS });
		return isMissing(result) ? said(result) : undefined;
	},

	canWaitForWork: true,

	async wait(child, timeoutSec, signal, forWork = false) {
		const result = await herdr(
			["agent", "wait", child.name, ...(forWork ? ["--until", "working"] : []), "--timeout", String(Math.round(timeoutSec * 1000))],
			{ signal },
		);
		if (result.code === 0) return { timedOut: false, note: result.stdout.trim(), status: findStatus(parseJson(result.stdout)) };
		if (/time[d _-]*out/i.test(`${result.stdout}\n${result.stderr}`)) return { timedOut: true };
		return { timedOut: false, error: failure("herdr agent wait", result).message };
	},

	async steer(child, message) {
		const result = await herdr(["agent", "prompt", child.name, ...literal(message)]);
		if (result.code !== 0) throw failure("herdr agent prompt", result);
	},
};

export function hostOps(host: Host): HostOps {
	return host === "app" ? appOps : tuiOps;
}

/**
 * End a child and remove what the host holds for it. A child the host says is gone is not asked to end, and a
 * record that is already removed is no problem. Returns what went wrong; never throws.
 */
export async function cleanupChild(child: ChildRef, gone = false): Promise<string[]> {
	const warnings: string[] = [];
	const run = async (what: string, result: Promise<ExecResult>, removal = false) => {
		const done = await result;
		if (done.code !== 0 && !(removal && isMissing(done))) warnings.push(failure(what, done).message);
	};
	const options = { timeoutMs: CLEANUP_TIMEOUT_MS };
	if (child.host === "app") {
		if (!gone) await run("hc kill", hc(["kill", child.name], options));
		await run("hc rm", hc(["rm", child.address ?? child.name], options), true);
	} else {
		if (!gone) await run("herdr agent send-keys", herdr(["agent", "send-keys", child.name, "ctrl+d"], options));
		if (child.tabId) await run("herdr tab close", herdr(["tab", "close", child.tabId], options), true);
	}
	return warnings;
}
