import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { ChildRef } from "../host.ts";

/** A temp directory that is removed when the test ends. It is named by its real path, which is how the extension names a folder. */
export function tempDir(t: TestContext, prefix = "herdr-subagents-"): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** Create an empty file, and its parent directories, then return its path. */
export function touch(path: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "");
	return path;
}

const originals = new WeakMap<TestContext, Map<string, string | undefined>>();
/** The tests whose environment is back as it was, so that a PATH with fake hosts first is gone. */
export const restored = new WeakSet<TestContext>();

function savedEnv(t: TestContext): Map<string, string | undefined> {
	const existing = originals.get(t);
	if (existing) return existing;
	const saved = new Map<string, string | undefined>();
	originals.set(t, saved);
	t.after(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		restored.add(t);
	});
	return saved;
}

/** Set environment variables for one test and restore the first-seen values afterwards. `undefined` unsets. */
export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
	const saved = savedEnv(t);
	for (const [key, value] of Object.entries(values)) {
		if (!saved.has(key)) saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

/** Write the profile file into an agent dir and point PI_CODING_AGENT_DIR at it. */
export function useProfiles(t: TestContext, profiles: unknown): string {
	const agentDir = tempDir(t, "herdr-subagents-agent-");
	writeFileSync(join(agentDir, "subagent-profiles.json"), JSON.stringify(profiles));
	setEnv(t, { PI_CODING_AGENT_DIR: agentDir });
	return agentDir;
}

export interface FakeResponse {
	stdout?: string;
	stderr?: string;
	code?: number;
	/** Delay before the fake answers. */
	sleepMs?: number;
	/** Hold the answer until this file exists. */
	gate?: string;
	/** Leave a background process holding the output pipes open after the fake exits. */
	daemon?: boolean;
	/** Ignore SIGTERM, and stay when the process that started it is gone. Writes this file once the signal is ignored, and the test ends the fake. */
	ignoreTerm?: string;
}

export interface FakeHosts {
	/** Directory holding the fake `hc` and `herdr`. */
	bin: string;
	/** Every call so far as `[binary, ...argv]`. */
	calls(): string[][];
	/** Process ids of the fake processes, in call order. */
	pids(): number[];
	/** When each fake process started, in call order, in milliseconds. */
	times(): number[];
	/** Background processes left behind by responses with `daemon: true`. */
	daemonPids(): number[];
	/**
	 * Canned answer for a command (`hc <cmd>` or `herdr <group> <cmd>`), or for one child with `command|name`.
	 * A list answers the nth call with the same arguments with its nth item, and then keeps repeating the last.
	 */
	respond(command: string, response: FakeResponse | FakeResponse[]): void;
	/** A path for a response's `gate`. The answer is held until `open` creates the file. */
	gate(label: string): string;
	open(gate: string): void;
	/** Let go every command that a gate holds. */
	release(): void;
	/** Write another fake herdr under a different file name, for HERDR_BIN_PATH. */
	extraBinary(name: string): string;
	/**
	 * From now on, have the fake note, as a call reaches it, the guardians that run at that moment: the processes whose command
	 * line holds `text`. What is running when the host is asked is a fact only the host can see, so the fake looks.
	 */
	watch(text: string): void;
	/** For each call in call order, the guardians that ran when it reached the fake. Empty for a call made before `watch`. */
	watched(): number[][];
}

// Stands in for hc and herdr: logs argv as JSON and answers from a canned-response file.
// Without a canned answer it behaves like the verified commands, deriving ids from the name.
// A wait with no answer blocks, as the real one does while a child works. Anything that waits
// ends when its parent does, so a killed test process leaves nothing behind.
const fakeHostScript = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");
const bin = path.basename(process.argv[1]);
const argv = process.argv.slice(2);
${guardianPids}
// What runs at the moment the host is asked, for a test that watches for it: the guardians whose command line holds the text.
const watch = process.env.FAKE_HOST_WATCH;
const watching = watch ? guardianPids(watch) : undefined;
fs.appendFileSync(process.env.FAKE_HOST_LOG, JSON.stringify({ bin, argv, pid: process.pid, at: Date.now(), watching }) + "\\n");
const lines = fs.readFileSync(process.env.FAKE_HOST_LOG, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line));
const calls = lines.filter((line) => line.bin === bin && JSON.stringify(line.argv) === JSON.stringify(argv)).length;
let responses = {};
try { responses = JSON.parse(fs.readFileSync(process.env.FAKE_HOST_RESPONSES, "utf8")); } catch {}
const flag = (name) => argv[argv.indexOf(name) + 1];
const words = bin === "hc" ? 1 : 2;
const command = bin === "hc" ? "hc " + argv[0] : "herdr " + argv[0] + " " + argv[1];
// The host sees names with a random suffix (review-1a2b3c4d5e6f7a8b) and addresses made from them (t-review-1a2b3c4d5e6f7a8b). A canned
// answer is keyed by the plain name, so it also matches those.
const plain = (arg) => arg.replace(/-[0-9a-f]{6,16}$/, "").replace(/^t-/, "");
// The last argument that has an answer wins, so a key ending in working beats one ending in the child name.
let response = [...argv.slice(words).reverse().flatMap((arg) => [command + "|" + arg, command + "|" + plain(arg)]), command].map((key) => responses[key]).find((found) => found !== undefined);
if (Array.isArray(response)) response = response[Math.min(calls - 1, response.length - 1)];
if (!response) {
	response = {};
	if (command === "hc run") {
		response.stdout = JSON.stringify({ address: "t-" + plain(flag("--name")), agent: "pi", name: flag("--name"), parent: "t1w", state: "live", turn: 0 });
	} else if (command === "hc get") {
		response.stdout = JSON.stringify({ address: argv[1], state: "live" });
	} else if (command === "herdr agent get") {
		response.stdout = JSON.stringify({ result: { agent: { name: argv[2] } } });
	} else if (command === "herdr tab create") {
		const label = plain(flag("--label"));
		response.stdout = JSON.stringify({ result: { tab: { tab_id: "w1:t-" + label }, root_pane: { pane_id: "w1:p-" + label } } });
	} else if (command === "hc wait" || command === "herdr agent wait") {
		response.sleepMs = 600000;
	}
}
if (response.ignoreTerm) {
	process.on("SIGTERM", () => {});
	fs.writeFileSync(response.ignoreTerm, "");
}
const parent = process.ppid;
const orphaned = () => process.ppid !== parent || process.ppid === 1;
const answer = () => {
	if (response.daemon) {
		const daemon = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "inherit" });
		daemon.unref();
		fs.appendFileSync(process.env.FAKE_HOST_LOG, JSON.stringify({ daemon: daemon.pid }) + "\\n");
	}
	if (response.stdout) process.stdout.write(response.stdout);
	if (response.stderr) process.stderr.write(response.stderr);
	process.exit(response.code ?? 0);
};
if (response.gate) {
	setInterval(() => {
		if (fs.existsSync(response.gate)) answer();
		else if (orphaned()) process.exit(1);
	}, 20);
} else {
	setTimeout(answer, response.sleepMs ?? 0);
	if ((response.sleepMs ?? 0) > 1000 && !response.ignoreTerm) setInterval(() => { if (orphaned()) process.exit(1); }, 200).unref();
}
`;

/** Put a fake `hc` and `herdr` first on PATH. PATH is otherwise system dirs only, so the real ones are out of reach. */
export function installFakeHosts(t: TestContext): FakeHosts {
	const root = tempDir(t, "herdr-subagents-fake-");
	const bin = join(root, "bin");
	const log = join(root, "calls.jsonl");
	const responsesFile = join(root, "responses.json");
	mkdirSync(bin);
	writeFileSync(log, "");
	writeFileSync(responsesFile, "{}");
	const responses: Record<string, FakeResponse | FakeResponse[]> = {};
	const gates: string[] = [];
	const install = (name: string) => {
		const path = join(bin, name);
		writeFileSync(path, fakeHostScript, { mode: 0o755 });
		return path;
	};
	install("hc");
	install("herdr");
	setEnv(t, {
		PATH: `${bin}${delimiter}/usr/bin${delimiter}/bin`,
		FAKE_HOST_LOG: log,
		FAKE_HOST_RESPONSES: responsesFile,
	});
	type Line = { bin: string; argv: string[]; pid: number; at: number; watching?: number[] } | { daemon: number };
	const lines = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Line);
	const entries = () => lines().flatMap((line) => ("bin" in line ? [line] : []));
	return {
		bin,
		calls: () => entries().map((entry) => [entry.bin, ...entry.argv]),
		pids: () => entries().map((entry) => entry.pid),
		times: () => entries().map((entry) => entry.at),
		daemonPids: () => lines().flatMap((line) => ("daemon" in line ? [line.daemon] : [])),
		respond(command, response) {
			responses[command] = response;
			writeFileSync(responsesFile, JSON.stringify(responses));
		},
		gate: (label) => {
			const path = join(root, `gate-${label}`);
			gates.push(path);
			return path;
		},
		open: (gate) => writeFileSync(gate, ""),
		release: () => gates.forEach((gate) => writeFileSync(gate, "")),
		extraBinary: install,
		watch: (text) => setEnv(t, { FAKE_HOST_WATCH: text }),
		watched: () => entries().map((entry) => entry.watching ?? []),
	};
}

export type Entry = Record<string, unknown>;

export const sessionHeader: Entry = { type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/work" };

export const message = (body: Entry): Entry => ({ type: "message", id: "m", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: body });

/** The entry, written `seconds` after the fixtures' common time. Replies are told apart by when they were written, so two replies of one session need two times. */
export const written = (entry: Entry, seconds: number): Entry => ({ ...entry, timestamp: new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString() });

export const user = (text: string): Entry => message({ role: "user", content: [{ type: "text", text }] });

export const assistant = (text: string | undefined, stopReason: string, extra: Entry = {}): Entry =>
	message({ role: "assistant", content: text === undefined ? [] : [{ type: "text", text }], stopReason, ...extra });

/** A message's usage as Pi writes it: its tokens, cache tokens included, and what they cost. */
export const usage = (input: number, output: number, cost: number, cacheRead = 0, cacheWrite = 0): Entry => ({
	input,
	output,
	cacheRead,
	cacheWrite,
	totalTokens: input + output + cacheRead + cacheWrite,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

/** The fields Pi writes on an assistant message that name its model and what it used. */
export const spent = (provider: string, model: string, used: Entry): Entry => ({ provider, model, usage: used });

/** The entry, as written at the time `ms`. A report tells how long a round ran from these, so a test sets them from the child's own start. */
export const at = (entry: Entry, ms: number): Entry => ({ ...entry, timestamp: new Date(ms).toISOString() });

export const toolUse = (): Entry =>
	message({ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], stopReason: "toolUse" });

export const toolResult = (): Entry =>
	message({ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "file" }], isError: false });

/** What a child's session holds when it works through a tool and then answers, 20 and 90 seconds after `started`, with the usage of both replies. */
export const metered = (started: number): Entry[] => [
	user("task"),
	at(assistant(undefined, "toolUse", spent("anthropic", "claude-a", usage(100, 20, 0.5, 1000, 50))), started + 20_000),
	toolResult(),
	at(assistant("no findings at all", "stop", spent("anthropic", "claude-b", usage(10, 10, 0.25))), started + 90_000),
];
/** What `metered` cost in all. The costs are powers of two, so that their sum is exact. */
export const meteredCost = 0.75;

export const jsonl = (entries: Entry[]): string => entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");

/** Write a child's session file the way Pi names it. */
export function writeSession(dir: string, entries: Entry[]): string {
	const path = join(dir, "2026-01-01T00-00-00-000Z_s1.jsonl");
	writeFileSync(path, jsonl([sessionHeader, ...entries]));
	return path;
}

/**
 * Process ids of the guardians whose command line names `served`: a guard file, or a directory that ends with a slash for every guard
 * file under it. The fake host runs this same function, as source, to see the guardians that run when it is asked, so it uses
 * nothing but `execFileSync`.
 */
export function guardianPids(served: string): number[] {
	// Match the guardian's own command line, not a shell that merely mentions the path.
	const listing = execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
	return listing
		.split("\n")
		.filter((line) => line.includes("guardian.ts") && line.includes(served))
		.map((line) => Number(line.trim().split(/\s+/)[0]));
}

/** The one bound every wait in the suite has. It is long, because a slow machine only costs time. */
export const WAIT_MS = 30_000;

/** Whether a process with this pid exists. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Poll until the condition holds, or fail after `ms`, also when the condition itself never answers. */
export async function until(condition: () => boolean | Promise<boolean>, ms = WAIT_MS): Promise<void> {
	const deadline = Date.now() + ms;
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<"expired">((resolve) => {
		timer = setTimeout(resolve, ms, "expired");
	});
	try {
		for (;;) {
			// The deadline is raced against the condition, so one that never answers cannot outlast it.
			const met = await Promise.race([condition(), expired]);
			if (met === true) return;
			if (met === "expired" || Date.now() > deadline) throw new Error("condition not met in time");
			await sleep(20);
		}
	} finally {
		clearTimeout(timer);
	}
}

/**
 * A promise's outcome, waited for no longer than `until` waits for anything. A promise that only settles if the code under
 * test behaves then fails the test, whose teardown still runs, and does not hang the run.
 */
export async function bounded<T>(promise: Promise<T>, ms = WAIT_MS): Promise<T> {
	const settled: { outcome?: { value: T } | { error: unknown } } = {};
	promise.then(
		(value) => (settled.outcome = { value }),
		(error: unknown) => (settled.outcome = { error }),
	);
	await until(() => settled.outcome !== undefined, ms);
	if (settled.outcome && "error" in settled.outcome) throw settled.outcome.error;
	return (settled.outcome as { value: T }).value;
}

/** Put a `ps` of the test's own first on PATH for the rest of the test, as a shell script: `exec /bin/ps "$@"` is the real one. */
export function useFakePs(t: TestContext, body: string): void {
	const dir = tempDir(t, "herdr-subagents-ps-");
	writeFileSync(join(dir, "ps"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	setEnv(t, { PATH: `${dir}${delimiter}${process.env.PATH}` });
}

/** Put a `node` of the test's own first on PATH for the rest of the test, as a shell script: whichever node the machine has behind it is out of reach. Returns the script's path. */
export function useFakeNode(t: TestContext, body: string): string {
	const dir = tempDir(t, "herdr-subagents-node-");
	const node = join(dir, "node");
	writeFileSync(node, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	setEnv(t, { PATH: `${dir}${delimiter}${process.env.PATH}` });
	return node;
}

/** A process the test started: it is killed when the test ends, and what it prints is kept. `said` waits until it has printed some text. */
function watched(t: TestContext, proc: ChildProcess) {
	const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
	t.after(() => {
		proc.kill("SIGKILL");
	});
	let output = "";
	proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
	return { proc, exited, said: (text: string) => until(() => output.includes(text)), output: () => output, kill: () => proc.kill("SIGKILL") };
}

/**
 * Run a script of this suite as a process of its own, which is killed when the test ends. Resolves once the script has printed
 * `ready`. `env` is added to what the script runs with, and what it starts runs with the same.
 */
export async function runScript(t: TestContext, script: string, args: string[], options: { env?: Record<string, string> } = {}) {
	const run = watched(t, spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL(script, import.meta.url)), ...args], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...options.env } }));
	await run.said("ready");
	return run;
}

/** Another Pi, as a process of its own: it names a guardian for `child` and lives until it is killed or the test ends. It is ready once its guardian is named. */
export const anotherPi = (t: TestContext, child: ChildRef, guardMs: number, options: { env?: Record<string, string> } = {}) =>
	runScript(t, "./guard-script.ts", [JSON.stringify(child), String(guardMs)], { env: options.env });

/** A process that stands in for a Pi, alive until the test kills it. */
export function fakeParent(t: TestContext): { pid: number; exited: Promise<void>; kill(): void } {
	const { proc, exited, kill } = watched(t, spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }));
	if (proc.pid === undefined) throw new Error("fake parent did not start");
	return { pid: proc.pid, exited, kill };
}

/** A process that stood in for a Pi and is gone. */
export async function goneParent(t: TestContext) {
	const parent = fakeParent(t);
	parent.kill();
	await bounded(parent.exited);
	return parent;
}

/**
 * The pid of a process that has ended and that nothing collects, so that it stays a zombie until the test ends: `kill(pid, 0)`
 * still finds it, and `ps` says `Z`. Its parent is a process that never waits for its children.
 */
export async function zombie(t: TestContext): Promise<number> {
	const parent = watched(t, spawn("sh", ["-c", "sleep 0.1 & echo $!; exec sleep 120"], { stdio: ["ignore", "pipe", "ignore"] }));
	await parent.said("\n");
	const pid = Number(parent.output().trim());
	await until(() => {
		try {
			return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().startsWith("Z");
		} catch {
			return false;
		}
	});
	return pid;
}
