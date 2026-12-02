// Cleans up children when the parent Pi dies without running session_shutdown, for example on kill -9.
// The extension spawns this file detached: `node --experimental-strip-types watcher.ts <parent pid> <state file>`.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type ChildRef, cleanupChild } from "./host.ts";
import { isRecord, packageTmpDir } from "./util.ts";

const POLL_MS = 2000;

/** A child to clean up, and the session that started it. */
interface WatchEntry extends ChildRef {
	session?: string;
}

/** What the state file holds: the children to clean up, and the watcher serving it. */
interface WatchState {
	watcher?: number;
	children: WatchEntry[];
}

/** One state file per Pi process, so every runtime that Pi loads in it finds the same one. */
export function watchStateFile(): string {
	return join(packageTmpDir(), `watch-${process.pid}.json`);
}

/** Replaced atomically so the watcher never reads half of it. */
export function writeWatchState(file: string, state: WatchState): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.tmp`, JSON.stringify(state));
	renameSync(`${file}.tmp`, file);
}

export function readWatchState(file: string): WatchState | undefined {
	try {
		const state: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isRecord(state) || !Array.isArray(state.children)) return undefined;
		return { watcher: typeof state.watcher === "number" ? state.watcher : undefined, children: state.children as WatchEntry[] };
	} catch {
		return undefined;
	}
}

export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Poll until the state file is gone or empty, or the parent dies and its children have been cleaned up. */
export async function watch(parentPid: number, stateFile: string, intervalMs = POLL_MS): Promise<void> {
	for (;;) {
		const children = readWatchState(stateFile)?.children;
		if (!children || children.length === 0) return;
		if (!isAlive(parentPid)) {
			await Promise.all(children.map((child) => cleanupChild(child)));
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
export function spawnWatcher(stateFile: string, node: string = nodeBinary()): number | undefined {
	const watcher = spawn(node, ["--experimental-strip-types", fileURLToPath(import.meta.url), String(process.pid), stateFile], {
		detached: true,
		stdio: "ignore",
	});
	watcher.on("error", () => {});
	watcher.unref();
	return watcher.pid;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	const [pid, stateFile] = process.argv.slice(2);
	void watch(Number(pid), stateFile);
}
