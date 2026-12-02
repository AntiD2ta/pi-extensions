import type { ChildRef } from "./host.ts";
import { isRecord, isStringArray } from "./util.ts";

/** Session entries of this type hold a snapshot of a child after each change. */
export const CHILD_ENTRY = "subagent-child";

/** What the parent was told about a child that stopped without a result. */
export type Notice = "blocked" | "error";

export interface Child extends ChildRef {
	cwd: string;
	/** The child's session dir. It is unique to the child, so it is the child's id. */
	sessionDir: string;
	/** The id of the parent session that started the child. A fork copies the entries, but not the ownership. */
	session: string;
	outlive: boolean;
	tools: string[];
	/** The last status seen: pending until a result says otherwise. */
	status: "pending" | "complete" | "failed" | "stopped";
	/** Messages this session sent with steer. */
	steers: string[];
	/** When the latest steer was sent, in milliseconds. */
	steerAt?: number;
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

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A persisted record, or undefined when it is not one. A record that lacks a current field is not one: nothing is migrated. */
function parseChild(value: unknown): Child | undefined {
	if (!isRecord(value)) return undefined;
	const { host, name, hostName, session, cwd, sessionDir, outlive, tools, status, steers, round, delivered } = value;
	if (
		(host !== "app" && host !== "tui") ||
		typeof name !== "string" ||
		typeof hostName !== "string" ||
		typeof session !== "string" ||
		typeof cwd !== "string" ||
		typeof sessionDir !== "string" ||
		typeof outlive !== "boolean" ||
		!isStringArray(tools) ||
		(status !== "pending" && status !== "complete" && status !== "failed" && status !== "stopped") ||
		!isStringArray(steers) ||
		typeof round !== "number" ||
		typeof delivered !== "boolean" ||
		(steers.length > 0 && typeof value.steerAt !== "number")
	) {
		return undefined;
	}
	return {
		host,
		name,
		hostName,
		session,
		address: text(value.address),
		tabId: text(value.tabId),
		paneId: text(value.paneId),
		cwd,
		sessionDir,
		outlive,
		tools,
		status,
		steers,
		steerAt: typeof value.steerAt === "number" ? value.steerAt : undefined,
		round,
		delivered,
		notice: value.notice === "blocked" || value.notice === "error" ? value.notice : undefined,
	};
}

/** Replay the session's child entries in order. The last snapshot of each child wins. */
export function restoreChildren(entries: readonly unknown[]): Child[] {
	const children = new Map<string, Child>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== CHILD_ENTRY || !isRecord(entry.data)) continue;
		const child = parseChild(entry.data.child);
		if (child) children.set(child.sessionDir, child);
	}
	return [...children.values()];
}
