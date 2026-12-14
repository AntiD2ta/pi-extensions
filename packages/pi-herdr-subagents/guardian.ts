// Ends a child when the Pi that started it dies without running session_shutdown, for example on kill -9. The extension
// writes a guard file for each child that must not outlive Pi, before the host makes anything for it, and spawns this
// file detached, one process per child:
// `node --experimental-strip-types guardian.ts <guard file> <poll ms> <guardian id> <give up ms>`.
// With `--probe` in place of the guard file it only loads and ends: how a node is tried before a guardian is started with it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, hostOps } from "./host.ts";
import { agentDir } from "./profiles.ts";
import { clip, errorMessage, isRecord, isStringArray } from "./util.ts";

/** How often a guardian looks at the Pi that owns its child, and how long it goes on trying to remove the child before it gives up. */
export interface GuardTiming {
	guardMs: number;
	giveUpMs: number;
	/** For the start of a guardian: how long each try at running its node may take, in order. Tests pass shorter ones. `PROBE_MS` when left out. */
	probeMs?: readonly number[];
	/** For the start of a guardian: how long what its node answered is reused for the next one. Tests pass shorter ones. `PROBE_REUSE_MS` when left out. */
	probeReuseMs?: number;
}

export const GUARD_TIMING: GuardTiming = { guardMs: 2000, giveUpMs: 24 * 60 * 60 * 1000 };
/** The longest pause between two tries at removing a child. */
const MAX_RETRY_MS = 60_000;

/** The Pi process that owns a child. Its start time tells it from a later process that was given the same pid. */
export interface Owner {
	pid: number;
	start?: string;
}

/** The guardian that serves a guard file: the id it was started with, and its process, which is told from a later one that was given the same pid by its start time. */
interface Guardian {
	id: string;
	pid?: number;
	start?: string;
}

/** What a guardian needs to remove a child, and whose it is. */
export interface Guard extends ChildRef {
	owner: Owner;
	/**
	 * The guardian that serves the file, so that a later runtime of the same Pi starts no second one. Only the guardian the
	 * file names acts on the child or on the file: one that finds another id there has been replaced, and ends.
	 */
	guardian?: Guardian;
	/** Remove the child now, though its owner lives: a start that failed and could not be rolled back. */
	abandoned?: boolean;
	/** The guardian gave up after `giveUpMs` without the host confirming the removal. The next Pi in this agent dir reports it. */
	gaveUp?: { at: number; warnings: string[] };
}

const guardDir = () => join(agentDir(), "subagents", ".guard");

/** One file per child, found by the name the host knows it by. Only the extension writes it. */
export const guardFile = (hostName: string) => join(guardDir(), `${hostName}.json`);

/** The directory the guard files are in, which only the user can use. */
function makeGuardDir(file: string): void {
	mkdirSync(dirname(dirname(file)), { recursive: true });
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
}

/** Replaced atomically, so the guardian never reads half of it. */
export function writeGuard(file: string, guard: Guard): void {
	makeGuardDir(file);
	writeFileSync(`${file}.tmp`, JSON.stringify(guard));
	renameSync(`${file}.tmp`, file);
}

function isGuard(value: unknown): value is Guard {
	return (
		isRecord(value) &&
		isRecord(value.owner) &&
		typeof value.owner.pid === "number" &&
		typeof value.name === "string" &&
		typeof value.hostName === "string" &&
		(value.host === "app" || value.host === "tui") &&
		(value.guardian === undefined || (isRecord(value.guardian) && typeof value.guardian.id === "string")) &&
		(value.gaveUp === undefined || (isRecord(value.gaveUp) && typeof value.gaveUp.at === "number" && isStringArray(value.gaveUp.warnings)))
	);
}

export function readGuard(file: string): Guard | undefined {
	try {
		const guard: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isGuard(guard) ? guard : undefined;
	} catch {
		return undefined;
	}
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** What `ps` says of a process, in one look: its state, and when it started as it prints that. Undefined when `ps` cannot say. */
function look(pid: number): { state: string; start: string } | undefined {
	try {
		const seen = /^(\S+)\s+(.+)$/.exec(execFileSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim());
		return seen ? { state: seen[1], start: seen[2] } : undefined;
	} catch {
		return undefined;
	}
}

/** When a process started, as `ps` prints it, or undefined when that cannot be read. */
export const processStart = (pid: number) => look(pid)?.start;

/** This Pi process. */
let self: Owner | undefined;
const me = (): Owner => (self ??= { pid: process.pid, start: processStart(process.pid) });
const isMine = ({ pid, start }: Owner) => pid === me().pid && start === me().start;

/**
 * Whether the process a pid and a start time name still runs: the one test of every process the guard files name, the owner and the
 * guardian alike. It is gone when no process has the pid, when the one that has it only waits to be collected, and when the one that
 * has it started at another time. It is unknown, and never taken for gone, when it cannot be told from another process: no start time
 * was kept, no pid was kept, or `ps` cannot read it.
 */
function lifeOf({ pid, start }: { pid?: number; start?: string }): "running" | "gone" | "unknown" {
	if (pid === undefined) return "unknown";
	if (!isAlive(pid)) return "gone";
	const seen = look(pid);
	if (seen === undefined) return isAlive(pid) ? "unknown" : "gone";
	if (seen.state.startsWith("Z")) return "gone";
	if (start === undefined) return "unknown";
	return seen.start === start ? "running" : "gone";
}

/** Whether the owner is alive and is still the process the guard was written for. One that cannot be told counts as alive. */
const ownerAlive = (owner: Owner) => lifeOf(owner) !== "gone";

/** Why this Pi may not guard the child, when its guard names another Pi as the owner: that Pi keeps it. */
const keptByAnother = (held: Guard | undefined) => (held && !isMine(held.owner) ? `its guard names another Pi as its owner (pid ${held.owner.pid}), which keeps the child` : undefined);

/**
 * Make sure a guardian serves the child, and knows where the host holds it. This runs before the host makes anything,
 * with the name alone, and again as the host's ids become known. A guardian of this Pi that runs, or that cannot be told from
 * another process, is kept, and one that is gone is replaced, so that two never run for one child. A child that another Pi owns is
 * that Pi's: nothing here takes it, and the guard stays as it is. Returns undefined once a guardian of this Pi serves the child,
 * and otherwise why none does, a guard that cannot be written included.
 */
export function guardChild({ host, name, hostName, workspaceId, address, tabId, paneId }: ChildRef, timing: GuardTiming, abandoned = false): string | undefined {
	const file = guardFile(hostName);
	const held = readGuard(file);
	const refused = keptByAnother(held);
	if (refused) return refused;
	const guard: Guard = { host, name, hostName, workspaceId, address, tabId, paneId, owner: me(), abandoned: abandoned || held?.abandoned, gaveUp: held?.gaveUp };
	try {
		if (held?.guardian && lifeOf(held.guardian) !== "gone") {
			writeGuard(file, { ...guard, guardian: held.guardian });
			return undefined;
		}
		const node = nodeBinary();
		// A node that cannot run the guardian is found out before the guard is written, so there is nothing to put back.
		const cause = nodeProblem(node, timing.probeMs ?? PROBE_MS, timing.probeReuseMs ?? PROBE_REUSE_MS);
		if (cause) return `its guardian could not be started with ${node} (${cause})`;
		// The node can take long, and another Pi may have guarded the child meanwhile: its guard is left as it is.
		const claimed = keptByAnother(readGuard(file));
		if (claimed) return claimed;
		const id = randomBytes(6).toString("hex");
		writeGuard(file, { ...guard, guardian: { id } });
		const pid = spawnGuardian(file, id, timing, node);
		if (pid === undefined) {
			// No guardian serves the file: it is put back as it was, so that nothing says one does.
			if (held) writeGuard(file, held);
			else rmSync(file, { force: true });
			return `its guardian could not be started with ${node}`;
		}
		writeGuard(file, { ...guard, guardian: { id, pid, start: processStart(pid) } });
	} catch (error) {
		return `its guard could not be written (${errorMessage(error)})`;
	}
}

/** The child is removed, so its guardian has nothing left to do. Only the guard of this Pi goes: another Pi's is its own. */
export function releaseGuard(hostName: string): void {
	const file = guardFile(hostName);
	const held = readGuard(file);
	if (held && isMine(held.owner)) rmSync(file, { force: true });
}

function allGuards(): Guard[] {
	let names: string[] = [];
	try {
		names = readdirSync(guardDir());
	} catch {
		// No child has been guarded yet.
	}
	return names.flatMap((name) => {
		const guard = name.endsWith(".json") ? readGuard(join(guardDir(), name)) : undefined;
		return guard ? [guard] : [];
	});
}

/** The children of this Pi that have a guard. */
export const ownGuards = (): Guard[] => allGuards().filter((guard) => isMine(guard.owner));

/**
 * Who answers for a child, as its guard says, which decides whether this Pi may take it. `free`: no guard names anyone. `mine`: this
 * Pi owns it. `other`: another Pi that lives owns it, and it is that Pi's. The rest are children whose owner is gone: `pending`,
 * their guardian is removing them; `stranded`, no guardian will, because it gave up or is gone; `unknown`, a guardian that cannot
 * be told from another process, so that nothing is known of what it does.
 */
export type Charge = { who: "free" | "mine" | "pending" | "stranded" | "unknown" } | { who: "other"; pid: number };

export function chargeOf(guard: Guard | undefined): Charge {
	if (!guard) return { who: "free" };
	if (guard.gaveUp) return { who: "stranded" };
	if (isMine(guard.owner)) return { who: "mine" };
	if (ownerAlive(guard.owner)) return { who: "other", pid: guard.owner.pid };
	const guardian = lifeOf(guard.guardian ?? {});
	return { who: guardian === "running" ? "pending" : guardian === "gone" ? "stranded" : "unknown" };
}

/** The children no guardian will remove, because it gave up or is gone with its owner: whoever owned them, they are told to the parent. */
export const strandedGuards = (): Guard[] => allGuards().filter((guard) => chargeOf(guard).who === "stranded");

/**
 * What the parent is told a stranded child by, and what its transcript acknowledges: the host name, which no other child ever has, and
 * the guardian its guard names, which no other guard of that host name ever has. A child that is guarded again and strands again is a
 * new incident, so an acknowledgement of the earlier one does not hide it, and does not let its guard go.
 */
export const incidentOf = ({ hostName, guardian }: Pick<Guard, "hostName" | "guardian">) => `${hostName}:${guardian?.id ?? ""}`;

/**
 * The parent has been told of a stranded child, so its guard has nothing more to keep. Nothing serves it, whoever it names as its
 * owner. Only the incident it was told of goes: a Pi that guarded the child again since has written a guard of its own, which stays.
 * The file is read again as it goes, as close to the removal as a file system allows without a lock.
 */
export function releaseStranded(told: Pick<Guard, "hostName" | "guardian">): void {
	const file = guardFile(told.hostName);
	const held = readGuard(file);
	if (held && incidentOf(held) === incidentOf(told)) rmSync(file, { force: true });
}

/** Wait `ms`, looking at the file every `slice`, so a guardian that is replaced or released does not sleep it out. */
async function pause(file: string, id: string, ms: number, slice: number): Promise<void> {
	for (let left = ms; left > 0 && readGuard(file)?.guardian?.id === id; left -= slice) await sleep(Math.min(left, slice));
}

/**
 * Remove the child, trying again after a growing pause until the host says it is gone, or `giveUpMs` have passed. The
 * file is only touched while it still names this guardian: one that replaced it keeps its own.
 */
async function cleanUp(file: string, id: string, { guardMs, giveUpMs }: GuardTiming): Promise<void> {
	const since = Date.now();
	for (let attempt = 0; ; attempt++) {
		const held = readGuard(file);
		if (held?.guardian?.id !== id) return;
		// A guardian that replaces this one in the middle of it ends this one before its next command.
		const warnings = await hostOps(held.host).cleanup(held, false, () => readGuard(file)?.guardian?.id === id);
		const now = readGuard(file);
		if (now?.guardian?.id !== id) return;
		if (warnings.length === 0) return rmSync(file, { force: true });
		if (Date.now() - since >= giveUpMs) return writeGuard(file, { ...now, gaveUp: { at: Date.now(), warnings: warnings.slice(0, 5).map((warning) => clip(warning, 300)) } });
		await pause(file, id, Math.min(guardMs * 2 ** attempt, MAX_RETRY_MS), guardMs);
	}
}

/** Poll until the file is gone or names another guardian, or its owner dies and the child is cleaned up. */
export async function guard(file: string, id: string, timing: Partial<GuardTiming> = {}): Promise<void> {
	const { guardMs, giveUpMs } = { ...GUARD_TIMING, ...timing };
	for (;;) {
		const held = readGuard(file);
		if (held?.guardian?.id !== id) return;
		if (held.abandoned || !ownerAlive(held.owner)) return cleanUp(file, id, { guardMs, giveUpMs });
		await sleep(guardMs);
	}
}

/** Pi may be a compiled binary, where execPath is not node, or run from a node that an upgrade has since deleted. Either way the node on PATH runs the guardian. */
export function nodeBinary(execPath: string = process.execPath): string {
	return /^node(\.exe)?$/i.test(basename(execPath)) && existsSync(execPath) ? execPath : "node";
}

/** Started with this in place of the guard file, the script loads and ends at once. */
const PROBE = "--probe";

/** How a node is asked to run this file. */
const guardianArgs = (...args: string[]) => ["--experimental-strip-types", fileURLToPath(import.meta.url), ...args];

/** How long each try at running a node on this file may take, in order. The first is the limit there was before, and the tries add up to 35 s: the longest Pi waits for a node, once in each `PROBE_REUSE_MS`. */
const PROBE_MS = [5000, 10_000, 20_000];

/** How long a success or a timeout of a node is reused for the next child. Short, because an upgrade can remove a node that worked. */
const PROBE_REUSE_MS = 30_000;

/** What each node last answered and when, by the node and the PATH that finds it: a bare `node` is the first one on the PATH. The time is monotonic, so a clock set back cannot stretch an answer. */
const probed = new Map<string, { at: number; cause: string | undefined }>();

/**
 * Why this node cannot run the guardian, or undefined when it can. A resume guards its children one after the other, and a node that
 * never answers would block Pi for all of `PROBE_MS` for each of them. So a success and a timeout are reused for `reuseMs`, and only
 * the first child waits. Any other failure returns at once, so it is not kept and the next child runs the node again: one that was
 * only being replaced works as soon as it is back. A success is reused no longer, because an upgrade can remove a node that worked: one
 * that is gone by the next start is found out then, and one that goes within `reuseMs` gives no pid when the guardian is spawned.
 */
function nodeProblem(node: string, limits: readonly number[], reuseMs: number): string | undefined {
	const key = `${node}\n${process.env.PATH ?? ""}`;
	const last = probed.get(key);
	if (last && performance.now() - last.at < reuseMs) return last.cause;
	const cause = probeNode(node, limits);
	if (cause === undefined || cause === "ETIMEDOUT") probed.set(key, { at: performance.now(), cause });
	return cause;
}

/**
 * Run this node on this file. A pid only says that the node was found: one that does not know the flag, or cannot load this file, gets a
 * pid and then ends, and the child would run with no guardian. So the node loads this file first. That blocks for a node's start, about
 * 0.1 s. A node that does not answer within a limit is killed with SIGKILL, which a shim cannot ignore. A start can be slow, as the first
 * run of a new file is on macOS, so only that failure is tried again, with the next limit, which is longer: a start that needs more time
 * fails again at the same limit, and a pause would block Pi as well. Any other failure is definite and ends the tries. `spawnSync`
 * blocks Pi's event loop, so the limits are the bound on the wait. The message names the last failure.
 */
function probeNode(node: string, limits: readonly number[]): string | undefined {
	let cause: string | undefined;
	for (const timeout of limits) {
		const probe = spawnSync(node, guardianArgs(PROBE), { stdio: "ignore", timeout, killSignal: "SIGKILL" });
		if (probe.status === 0) return undefined;
		const code = (probe.error as NodeJS.ErrnoException | undefined)?.code;
		cause = code ?? probe.signal ?? `exit ${probe.status}`;
		if (code !== "ETIMEDOUT") break;
	}
	return cause;
}

/** Start the guardian the file names as a detached process that outlives this one. Returns its pid. */
export function spawnGuardian(file: string, id: string, timing: GuardTiming, node: string = nodeBinary()): number | undefined {
	const guardian = spawn(node, guardianArgs(file, String(timing.guardMs), id, String(timing.giveUpMs)), { detached: true, stdio: "ignore" });
	guardian.on("error", () => {});
	guardian.unref();
	return guardian.pid;
}

/** Whether this file was started as a script. Importing it must never throw, even when argv[1] is no real file, as in a compiled Pi. */
function isEntryPoint(): boolean {
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return false;
	}
}

if (isEntryPoint()) {
	const [file, guardMs, id, giveUpMs] = process.argv.slice(2);
	if (file !== PROBE) void guard(file, id, { guardMs: Number(guardMs) || GUARD_TIMING.guardMs, giveUpMs: Number(giveUpMs) || GUARD_TIMING.giveUpMs });
}
