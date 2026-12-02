// Cleans up children when the parent Pi dies without running session_shutdown, for example on kill -9.
// The extension spawns this file detached: `node --experimental-strip-types watcher.ts <parent pid> <state file> <token>`.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, hostOps } from "./host.ts";
import { agentDir } from "./profiles.ts";
import { isRecord } from "./util.ts";

const POLL_MS = 2000;
/** Tries at cleaning up children that do not go on the first try, with a growing pause between them. */
const CLEANUP_ATTEMPTS = 5;

/** A child to clean up, and the session that started it. */
export interface WatchEntry extends ChildRef {
	session?: string;
}

/** What the state file holds: the children to clean up, and who writes and serves it. */
export interface WatchState {
	/** The Pi process the file belongs to. A file with another owner was left by an earlier process with the same pid. */
	owner?: string;
	watcher?: number;
	/** Names the watcher that serves the file. A watcher whose token is not the file's has been replaced and ends. */
	token?: string;
	children: WatchEntry[];
}

const OWNER = Symbol.for("pi-herdr-subagents.owner");

/** Names this Pi process. It sits on `globalThis`, so a reload, which loads this module again, keeps it. */
export function processOwner(): string {
	const holder = globalThis as Record<symbol, string | undefined>;
	holder[OWNER] ??= randomUUID();
	return holder[OWNER];
}

/** One state file per Pi process, in a private dir, so every runtime that Pi loads in it finds the same one. */
export function watchStateFile(): string {
	return join(agentDir(), "subagents", ".watch", `watch-${process.pid}.json`);
}

/** Replaced atomically so the watcher never reads half of it. */
export function writeWatchState(file: string, state: WatchState): void {
	mkdirSync(dirname(dirname(file)), { recursive: true });
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(`${file}.tmp`, JSON.stringify(state));
	renameSync(`${file}.tmp`, file);
}

export function readWatchState(file: string): WatchState | undefined {
	try {
		const state: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isRecord(state) || !Array.isArray(state.children)) return undefined;
		return {
			owner: typeof state.owner === "string" ? state.owner : undefined,
			watcher: typeof state.watcher === "number" ? state.watcher : undefined,
			token: typeof state.token === "string" ? state.token : undefined,
			children: state.children as WatchEntry[],
		};
	} catch {
		return undefined;
	}
}

/** This process's own state file. One left by an earlier process with the same pid is not its own. */
export function ownState(file: string): WatchState | undefined {
	const state = readWatchState(file);
	return state?.owner === processOwner() ? state : undefined;
}

/** The children other sessions of this process left on the list. They stay there whatever happens to the watcher. */
export function otherSessions(file: string, session: string): WatchEntry[] {
	return (ownState(file)?.children ?? []).filter((entry) => entry.session !== session);
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Poll until the state file is gone, empty or served by a newer watcher, or the parent dies and its children are cleaned up. */
export async function watch(parentPid: number, stateFile: string, token?: string, intervalMs = POLL_MS): Promise<void> {
	for (;;) {
		const state = readWatchState(stateFile);
		if (!state || state.children.length === 0 || (token !== undefined && state.token !== token)) return;
		if (!isAlive(parentPid)) {
			let remaining = state.children;
			for (let attempt = 0; remaining.length > 0 && attempt < CLEANUP_ATTEMPTS; attempt++) {
				if (attempt > 0) await sleep(intervalMs * 2 ** (attempt - 1));
				const results = await Promise.all(remaining.map(async (entry) => ({ entry, warnings: await hostOps(entry.host).cleanup(entry) })));
				remaining = results.filter((result) => result.warnings.length > 0).map((result) => result.entry);
			}
			rmSync(stateFile, { force: true });
			return;
		}
		await sleep(intervalMs);
	}
}

/** Pi may be a compiled binary, where execPath is not node. */
export function nodeBinary(execPath: string = process.execPath): string {
	return /^node(\.exe)?$/i.test(basename(execPath)) ? execPath : "node";
}

/** Start the watcher as a detached process that outlives this one. Returns its pid. */
export function spawnWatcher(stateFile: string, token: string, node: string = nodeBinary()): number | undefined {
	const watcher = spawn(node, ["--experimental-strip-types", fileURLToPath(import.meta.url), String(process.pid), stateFile, token], {
		detached: true,
		stdio: "ignore",
	});
	watcher.on("error", () => {});
	watcher.unref();
	return watcher.pid;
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
	const [pid, stateFile, token] = process.argv.slice(2);
	void watch(Number(pid), stateFile, token);
}
