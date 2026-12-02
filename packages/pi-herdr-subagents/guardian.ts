// Ends a child when the Pi that started it dies without running session_shutdown, for example on kill -9. The extension
// writes a guard file for each child that must not outlive Pi, before the host makes anything for it, and spawns this
// file detached, one process per child: `node --experimental-strip-types guardian.ts <guard file> <poll ms>`.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, hostOps } from "./host.ts";
import { agentDir } from "./profiles.ts";
import { isRecord } from "./util.ts";

const POLL_MS = 2000;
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
	/** The guardian process serving the file, so that a later runtime of the same Pi starts no second one. */
	guardian?: number;
	/** Remove the child now, though its owner lives: a start that failed and could not be rolled back. */
	abandoned?: boolean;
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
	return isRecord(value) && isRecord(value.owner) && typeof value.owner.pid === "number" && typeof value.name === "string" && typeof value.hostName === "string" && (value.host === "app" || value.host === "tui");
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
 * process left, or a guardian that died, is taken over.
 */
export function guardChild({ host, name, hostName, address, tabId, paneId }: ChildRef, intervalMs: number, abandoned = false): void {
	const file = guardFile(hostName);
	const held = readGuard(file);
	const served = held?.guardian !== undefined && isMine(held.owner) && isAlive(held.guardian);
	const guard: Guard = { host, name, hostName, address, tabId, paneId, owner: me(), guardian: served ? held.guardian : undefined, abandoned: abandoned || held?.abandoned };
	writeGuard(file, guard);
	if (!served) writeGuard(file, { ...guard, guardian: spawnGuardian(file, intervalMs) });
}

/** The child is removed, so its guardian has nothing left to do. */
export const releaseGuard = (hostName: string) => rmSync(guardFile(hostName), { force: true });

/** The children of this Pi that have a guard. */
export function ownGuards(): Guard[] {
	let names: string[] = [];
	try {
		names = readdirSync(guardDir());
	} catch {
		// No child has been guarded yet.
	}
	return names.flatMap((name) => {
		const guard = name.endsWith(".json") ? readGuard(join(guardDir(), name)) : undefined;
		return guard && isMine(guard.owner) ? [guard] : [];
	});
}

/** Remove the child, trying again after a growing pause until the host says it is gone. */
async function cleanUp(file: string, intervalMs: number): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		const guard = readGuard(file);
		if (!guard) return;
		if ((await hostOps(guard.host).cleanup(guard)).length === 0) return rmSync(file, { force: true });
		await sleep(Math.min(intervalMs * 2 ** attempt, MAX_RETRY_MS));
	}
}

/** Poll until the file is gone, because the extension removed the child itself, or its owner dies and the child is cleaned up. */
export async function guard(file: string, intervalMs = POLL_MS): Promise<void> {
	for (;;) {
		const held = readGuard(file);
		if (!held) return;
		if (held.abandoned || !ownerAlive(held.owner)) return cleanUp(file, intervalMs);
		await sleep(intervalMs);
	}
}

/** Pi may be a compiled binary, where execPath is not node. */
export function nodeBinary(execPath: string = process.execPath): string {
	return /^node(\.exe)?$/i.test(basename(execPath)) ? execPath : "node";
}

/** Start the guardian as a detached process that outlives this one. Returns its pid. */
export function spawnGuardian(file: string, intervalMs: number, node: string = nodeBinary()): number | undefined {
	const guardian = spawn(node, ["--experimental-strip-types", fileURLToPath(import.meta.url), file, String(intervalMs)], { detached: true, stdio: "ignore" });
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
	const [file, intervalMs] = process.argv.slice(2);
	void guard(file, Number(intervalMs) || POLL_MS);
}
