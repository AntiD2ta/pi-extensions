import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function unique<T>(items: readonly T[]): T[] {
	return [...new Set(items)];
}

/** Expand a leading `~/` only. */
export function expandHome(path: string): string {
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Where the watcher's state file lives. */
export const packageTmpDir = () => join(tmpdir(), "pi-herdr-subagents");
