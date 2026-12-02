import type { ChildRef } from "./host.ts";
import { isRecord, isStringArray } from "./util.ts";

/** Session entries of this type hold a snapshot of a child after each change. */
export const CHILD_ENTRY = "subagent-child";

/** What the parent was told about a child that stopped without a result. */
export type Notice = "blocked" | "error";

export interface Child extends ChildRef {
	cwd: string;
	sessionDir: string;
	outlive: boolean;
	tools: string[];
	/** The last status seen: pending until a result says otherwise. */
	status: "pending" | "complete" | "failed" | "stopped";
	/** Messages this session sent with steer. */
	steers: string[];
	/** Steering rounds so far. Each steer starts a new one. */
	round: number;
	/** Whether the parent has this round's result. */
	delivered: boolean;
	/** The notice sent for the child's current stop, until it works again. */
	notice?: Notice;
	/** What the host said when the child stopped working without a result yet. Not persisted. */
	hostNote?: string;
}

export interface ChildEntry {
	event: "start" | "steer" | "result" | "notice" | "stop";
	child: Child;
}

const isStatus = (value: unknown): value is Child["status"] =>
	value === "pending" || value === "complete" || value === "failed" || value === "stopped";
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A persisted record, or undefined when it is not one. */
function parseChild(value: unknown): Child | undefined {
	if (!isRecord(value)) return undefined;
	const { host, name, cwd, sessionDir, outlive, tools, status, steers, round, delivered } = value;
	if (
		(host !== "app" && host !== "tui") ||
		typeof name !== "string" ||
		typeof cwd !== "string" ||
		typeof sessionDir !== "string" ||
		typeof outlive !== "boolean" ||
		!isStringArray(tools) ||
		!isStatus(status) ||
		!isStringArray(steers) ||
		typeof round !== "number" ||
		typeof delivered !== "boolean"
	) {
		return undefined;
	}
	return {
		host,
		name,
		address: text(value.address),
		tabId: text(value.tabId),
		paneId: text(value.paneId),
		cwd,
		sessionDir,
		outlive,
		tools,
		status,
		steers,
		round,
		delivered,
		notice: value.notice === "blocked" || value.notice === "error" ? value.notice : undefined,
	};
}

/** Replay the session's child entries in order. The last snapshot of each name wins. */
export function restoreChildren(entries: readonly unknown[]): Child[] {
	const children = new Map<string, Child>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== CHILD_ENTRY || !isRecord(entry.data)) continue;
		const child = parseChild(entry.data.child);
		if (child) children.set(child.name, child);
	}
	return [...children.values()];
}
