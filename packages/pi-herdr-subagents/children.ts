import type { Verdict } from "./acceptance.ts";
import type { ChildRef } from "./host.ts";
import { type Metrics, readMetrics } from "./metrics.ts";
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
	/** The model the parent asked for, cut to what a reply shows. Left out of a record written before it was kept. */
	model?: string;
	/** When the child was launched, in milliseconds: the start of round 0. Left out of a record written before it was kept. */
	startedAt?: number;
	/** The last status seen: pending until a result says otherwise. */
	status: "pending" | "complete" | "failed" | "stopped";
	/** Messages this session sent with steer. */
	steers: string[];
	/** When the latest steer was sent, in milliseconds. */
	steerAt?: number;
	/** Steering rounds so far. Each steer starts a new one. */
	round: number;
	/** Whether the parent has this round's latest reported reply. */
	delivered: boolean;
	/** When the final reply was written that this round's latest report or read carries. A reply written after it is another update of the round. */
	repliedAt?: number;
	/** How many later final replies of this round were reported or read after its first. Left out until there is one. */
	updates?: number;
	/** The notice sent for the child's current stop, until it works again. */
	notice?: Notice;
	/** What the host said when the child stopped working without a result yet. Not persisted. */
	hostNote?: string;
}

/**
 * What the parent is to be told about one round of a child, kept in the session until the parent's transcript has it: the
 * result, or the failure with the words only the host had, cut to what a message can show. It outlives the child.
 */
export interface Report {
	round: number;
	/** How many messages the child was sent after its task. `verdict.steering` holds the last few. */
	steered: number;
	verdict: Verdict;
	/** The round's duration, what the session had cost and the model, as of the reply the report carries. Left out of a report kept by an earlier version. */
	metrics?: Metrics;
}

export interface ChildEntry {
	event: "start" | "steer" | "result" | "notice" | "report" | "stop";
	child: Child;
	/** A report to keep until it is delivered, or `null` to take back one that was never sent. Left out when nothing changes. */
	report?: Report | null;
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
		workspaceId: text(value.workspaceId),
		cwd,
		sessionDir,
		outlive,
		tools,
		model: text(value.model),
		startedAt: typeof value.startedAt === "number" ? value.startedAt : undefined,
		status,
		steers,
		steerAt: typeof value.steerAt === "number" ? value.steerAt : undefined,
		round,
		delivered,
		repliedAt: typeof value.repliedAt === "number" ? value.repliedAt : undefined,
		updates: typeof value.updates === "number" ? value.updates : undefined,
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

/** The extension wrote it, and cut it then, so its fields are taken as they are. */
function isVerdict(value: unknown): value is Verdict {
	return isRecord(value) && (value.status === "complete" || value.status === "failed") && Array.isArray(value.steering);
}

/** The report each child is still to be told, by session dir: the last one kept, unless a later entry took it back. */
export function restoreReports(entries: readonly unknown[]): Map<string, Report> {
	const reports = new Map<string, Report>();
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== CHILD_ENTRY || !isRecord(entry.data) || !isRecord(entry.data.child)) continue;
		const { report } = entry.data;
		const dir = entry.data.child.sessionDir;
		if (typeof dir !== "string" || report === undefined) continue;
		if (report === null) reports.delete(dir);
		else if (isRecord(report) && typeof report.round === "number" && typeof report.steered === "number" && isVerdict(report.verdict)) {
			const metrics = readMetrics(report.metrics);
			reports.set(dir, { round: report.round, steered: report.steered, verdict: report.verdict, ...(metrics ? { metrics } : {}) });
		}
	}
	return reports;
}
