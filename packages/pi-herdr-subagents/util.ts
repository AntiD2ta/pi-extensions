import { homedir } from "node:os";
import { join } from "node:path";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The text cut to `max` bytes, with an ellipsis, and never in the middle of a character. */
export function clip(text: string, max: number): string {
	if (Buffer.byteLength(text) <= max) return text;
	return `${Buffer.from(text).subarray(0, max).toString().replace(/\uFFFD$/, "")}…`;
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
