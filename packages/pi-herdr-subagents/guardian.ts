// Ends a child when the Pi that started it dies without running session_shutdown, for example on kill -9. The extension
// writes a guard file for each child that must not outlive Pi, before the host makes anything for it, and spawns this
// file detached, one process per child:
// `node --experimental-strip-types guardian.ts <guard file> <poll ms> <guardian id> <give up ms>`.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, hostOps } from "./host.ts";
import { agentDir } from "./profiles.ts";
import { clip, isRecord, isStringArray } from "./util.ts";

/** How often a guardian looks at the Pi that owns its child, how long it goes on trying to remove the child before it gives up, and how long a Pi waits for another that is changing the same guard file. */
export interface GuardTiming {
	guardMs: number;
	giveUpMs: number;
	/** The wait for a guard file that another process is changing: 10 seconds when it is not given. */
	lockMs?: number;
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

/** A field of a process, as `ps` prints it, or undefined when that cannot be read. */
function processField(pid: number, field: "lstart" | "stat"): string | undefined {
	try {
		return execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** When a process started, as `ps` prints it, or undefined when that cannot be read. */
export const processStart = (pid: number) => processField(pid, "lstart");

/** Alive, and not only waiting for its parent to collect it. */
const isRunning = (pid: number) => isAlive(pid) && !processField(pid, "stat")?.startsWith("Z");

/** This Pi process. */
let self: Owner | undefined;
const me = (): Owner => (self ??= { pid: process.pid, start: processStart(process.pid) });
const isMine = ({ pid, start }: Owner) => pid === me().pid && start === me().start;

/** Whether the owner is alive and is still the process the guard was written for. A start time that cannot be read says nothing. */
function ownerAlive({ pid, start }: Owner): boolean {
	if (!isAlive(pid)) return false;
	const now = start === undefined ? undefined : processStart(pid);
	return now === undefined || now === start;
}

/** Whether the guardian a file names is still that process. A start time that cannot be read says nothing. */
const guardianAlive = ({ pid, start }: Guardian) => pid !== undefined && ownerAlive({ pid, start });

/** Block this thread for `ms`: the takeover is one step, and waits where it stands without giving up the thread. */
const blockFor = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The longest a guardian is given to end after each signal. */
const STOP_WAIT_MS = 1000;

/**
 * What a look at the guardian a file names finds. `unknown` is a process that holds its pid and cannot be told from it: the file
 * holds no start time to compare, or `ps` could not read this one.
 */
function standing({ pid, start }: Guardian): "running" | "gone" | "unknown" {
	if (pid === undefined || !isRunning(pid)) return "gone";
	if (start === undefined) return "unknown";
	const now = processStart(pid);
	if (now === undefined) return isRunning(pid) ? "unknown" : "gone";
	// A pid that another process holds now is no guardian.
	return now === start ? "running" : "gone";
}

/**
 * Ask the guardian a file names to end, and wait until it has. True once it is gone. False when it is not: it still runs, or what
 * runs under its pid cannot be told from it, and then nothing is signalled. The guardian is looked at again before each signal,
 * because after the first one its pid may be some other process's.
 */
function tryStopGuardian(guardian: Guardian): boolean {
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (guardian.pid === undefined || standing(guardian) !== "running") break;
		try {
			process.kill(guardian.pid, signal);
		} catch {
			break;
		}
		const deadline = Date.now() + STOP_WAIT_MS;
		while (standing(guardian) === "running" && Date.now() < deadline) blockFor(10);
	}
	return standing(guardian) === "gone";
}

/** The longest a process waits for another that is changing the same guard file, which takes that one seconds at most. */
const LOCK_WAIT_MS = 10_000;

/** The process that holds a lock, which the lock itself names, or undefined when it names none. */
function lockHolder(lock: string): Owner | undefined {
	try {
		const holder: unknown = JSON.parse(readlinkSync(lock));
		return isRecord(holder) && typeof holder.pid === "number" ? { pid: holder.pid, start: typeof holder.start === "string" ? holder.start : undefined } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Run `work` while no other process changes this guard file: the processes that take a child over, or let a stranded child go,
 * take turns, so that none reads what another is in the middle of changing. A lock whose holder is gone is broken. False when
 * another process kept the file for too long, and `work` did not run.
 */
function exclusively(file: string, work: () => void, lockMs = LOCK_WAIT_MS): boolean {
	makeGuardDir(file);
	const lock = `${file}.lock`;
	const deadline = Date.now() + lockMs;
	for (;;) {
		try {
			// The holder is the text of the link itself, so that no lock is ever seen without one.
			symlinkSync(JSON.stringify(me()), lock);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const holder = lockHolder(lock);
		// A holder that is gone, or that only waits to be collected, is working on nothing.
		if (holder && !(isRunning(holder.pid) && ownerAlive(holder))) rmSync(lock, { force: true });
		else if (Date.now() >= deadline) return false;
		else blockFor(20);
	}
	try {
		work();
	} finally {
		rmSync(lock, { force: true });
	}
	return true;
}

/**
 * Make sure a guardian serves the child, and knows where the host holds it. This runs before the host makes anything,
 * with the name alone, and again as the host's ids become known. A live guardian of this Pi is kept. A guard another
 * process left, or a guardian that died, is taken over: the guardian the file names is ended first, and only then is the
 * new one named in the file, so that two never run for one child. Returns undefined once a guardian of this Pi serves the
 * child, and otherwise why none does: a guardian that is not confirmed gone is left in charge, with its owner as it was, and
 * so is a file that another process keeps. The note of a guardian that gave up stays until the parent has been told of it.
 */
export function guardChild({ host, name, hostName, workspaceId, address, tabId, paneId }: ChildRef, timing: GuardTiming, abandoned = false): string | undefined {
	const file = guardFile(hostName);
	let problem: string | undefined;
	const adopt = () => {
		const held = readGuard(file);
		const guard: Guard = { host, name, hostName, workspaceId, address, tabId, paneId, owner: me(), abandoned: abandoned || held?.abandoned, gaveUp: held?.gaveUp };
		if (held?.guardian && isMine(held.owner) && guardianAlive(held.guardian)) return writeGuard(file, { ...guard, guardian: held.guardian });
		if (held?.guardian && !tryStopGuardian(held.guardian)) {
			problem = `the guardian that serves it${held.guardian.pid === undefined ? "" : ` (process ${held.guardian.pid})`} is still running, or cannot be told from another process, so it stays in charge and no guardian of this Pi was started`;
			return;
		}
		const id = randomBytes(6).toString("hex");
		writeGuard(file, { ...guard, guardian: { id } });
		const pid = spawnGuardian(file, id, timing);
		writeGuard(file, { ...guard, guardian: { id, pid, start: pid === undefined ? undefined : processStart(pid) } });
	};
	return exclusively(file, adopt, timing.lockMs) ? problem : "another process is changing its guard file";
}

/** The child is removed, so its guardian has nothing left to do. */
export const releaseGuard = (hostName: string) => rmSync(guardFile(hostName), { force: true });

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
 * The children whose guardian gave up on removing them: those that no guardian serves now, whoever owned them, and those that
 * this Pi adopted since, whose note stays until the parent has been told. One that a guardian of another Pi serves is that Pi's.
 */
export const strandedGuards = (): Guard[] =>
	allGuards().filter((guard) => guard.gaveUp !== undefined && (isMine(guard.owner) || !(guard.guardian && guardianAlive(guard.guardian))));

/**
 * The parent has been told of `told`: if the guard is still as it was then, one that nothing serves goes, and one that a guardian
 * of this Pi serves loses only its note. A guard that another guardian has taken over since, or that gave up again, is not the one
 * the parent was told of, and stays.
 */
export function releaseStranded(told: Guard, { lockMs }: GuardTiming): void {
	const file = guardFile(told.hostName);
	exclusively(
		file,
		() => {
			const held = readGuard(file);
			if (!held || held.gaveUp?.at !== told.gaveUp?.at) return;
			if (isMine(held.owner)) writeGuard(file, { ...held, gaveUp: undefined });
			else if (!(held.guardian && guardianAlive(held.guardian))) rmSync(file, { force: true });
		},
		lockMs,
	);
}

/** Wait `ms`, looking at the file every `slice`, so a guardian that is replaced or released does not sleep it out. */
async function pause(file: string, id: string, ms: number, slice: number): Promise<void> {
	for (let left = ms; left > 0 && readGuard(file)?.guardian?.id === id; left -= slice) await sleep(Math.min(left, slice));
}

/**
 * Remove the child, trying again after a growing pause until the host says it is gone, or `giveUpMs` have passed. The
 * file is only touched while it still names this guardian: one that took the child over keeps its own.
 */
async function cleanUp(file: string, id: string, { guardMs, giveUpMs }: GuardTiming): Promise<void> {
	const since = Date.now();
	for (let attempt = 0; ; attempt++) {
		const held = readGuard(file);
		if (held?.guardian?.id !== id) return;
		// Another guardian that takes the child over in the middle of it ends this one before its next command.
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

/** Pi may be a compiled binary, where execPath is not node. */
export function nodeBinary(execPath: string = process.execPath): string {
	return /^node(\.exe)?$/i.test(basename(execPath)) ? execPath : "node";
}

/** Start the guardian the file names as a detached process that outlives this one. Returns its pid. */
export function spawnGuardian(file: string, id: string, timing: GuardTiming, node: string = nodeBinary()): number | undefined {
	const guardian = spawn(node, ["--experimental-strip-types", fileURLToPath(import.meta.url), file, String(timing.guardMs), id, String(timing.giveUpMs)], { detached: true, stdio: "ignore" });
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
	void guard(file, id, { guardMs: Number(guardMs) || GUARD_TIMING.guardMs, giveUpMs: Number(giveUpMs) || GUARD_TIMING.giveUpMs });
}
