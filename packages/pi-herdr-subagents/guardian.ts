// Ends a child when the Pi that started it dies without running session_shutdown, for example on kill -9. The extension
// writes a guard file for each child that must not outlive Pi, before the host makes anything for it, and spawns this
// file detached, one process per child:
// `node --experimental-strip-types guardian.ts <guard file> <poll ms> <guardian id> <give up ms>`.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, hostOps } from "./host.ts";
import { agentDir } from "./profiles.ts";
import { clip, isRecord, isStringArray } from "./util.ts";

/** How often a guardian looks at the Pi that owns its child, and how long it goes on trying to remove the child before it gives up. */
export interface GuardTiming {
	guardMs: number;
	giveUpMs: number;
}

export const GUARD_TIMING: GuardTiming = { guardMs: 2000, giveUpMs: 24 * 60 * 60 * 1000 };
/** The longest pause between two tries at removing a child. */
const MAX_RETRY_MS = 60_000;

/** The Pi process that owns a child. Its start time tells it from a later process that was given the same pid. */
export interface Owner {
	pid: number;
	start?: string;
}

/** What a guardian needs to remove a child, and whose it is. */
export interface Guard extends ChildRef {
	owner: Owner;
	/**
	 * The guardian that serves the file: the id it was started with, and its pid, so that a later runtime of the same Pi
	 * starts no second one. Only the guardian the file names acts on the child or on the file: one that finds another id
	 * there has been replaced, and ends.
	 */
	guardian?: { id: string; pid?: number };
	/** Remove the child now, though its owner lives: a start that failed and could not be rolled back. */
	abandoned?: boolean;
	/** The guardian gave up after `giveUpMs` without the host confirming the removal. The next Pi in this agent dir reports it. */
	gaveUp?: { at: number; warnings: string[] };
}

const guardDir = () => join(agentDir(), "subagents", ".guard");

/** One file per child, found by the name the host knows it by. Only the extension writes it. */
export const guardFile = (hostName: string) => join(guardDir(), `${hostName}.json`);

/** Replaced atomically, so the guardian never reads half of it. */
export function writeGuard(file: string, guard: Guard): void {
	mkdirSync(dirname(dirname(file)), { recursive: true });
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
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

/** When a process started, as `ps` prints it, or undefined when that cannot be read. */
export function processStart(pid: number): string | undefined {
	try {
		return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || undefined;
	} catch {
		return undefined;
	}
}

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

/**
 * Make sure a guardian serves the child, and knows where the host holds it. This runs before the host makes anything,
 * with the name alone, and again as the host's ids become known. A live guardian of this Pi is kept. A guard another
 * process left, or a guardian that died, is taken over: the new guardian is named in the file before it starts, and the
 * one it replaces finds another id there and ends, without touching the host or the file.
 */
export function guardChild({ host, name, hostName, address, tabId, paneId }: ChildRef, timing: GuardTiming, abandoned = false): void {
	const file = guardFile(hostName);
	const held = readGuard(file);
	const guard: Guard = { host, name, hostName, address, tabId, paneId, owner: me(), abandoned: abandoned || held?.abandoned };
	if (held?.guardian?.pid !== undefined && isMine(held.owner) && isAlive(held.guardian.pid)) return writeGuard(file, { ...guard, guardian: held.guardian });
	const id = randomBytes(6).toString("hex");
	writeGuard(file, { ...guard, guardian: { id } });
	writeGuard(file, { ...guard, guardian: { id, pid: spawnGuardian(file, id, timing) } });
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

/** The children whose guardian gave up on removing them, whoever owned them. */
export const strandedGuards = (): Guard[] => allGuards().filter((guard) => guard.gaveUp !== undefined);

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
		const warnings = await hostOps(held.host).cleanup(held);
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
