import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Host } from "./host.ts";
import { type Metrics, modelOf, withCostOf } from "./metrics.ts";
import { errorMessage, isRecord } from "./util.ts";

export interface Steering {
	source: "parent" | "human";
	text: string;
	/** The steering round a parent's steer was sent in, when it says so. */
	round?: number;
	/** In the extension's envelope, but with no round, as an earlier version sent a steer. A message that only came through hc is not. */
	untagged?: boolean;
}

export interface Verdict {
	status: "complete" | "pending" | "failed";
	/** The final reply, when complete. */
	text?: string;
	/** Why it failed, in words of the extension's own. */
	reason?: string;
	/** What the child's session says went wrong, in its own words. A report puts it in the output fence. */
	detail?: string;
	/** Failed only because the child has written no session file yet. */
	noSession?: boolean;
	/** Failed on a provider error, which Pi may retry. */
	transient?: boolean;
	/** When the final reply was written, in milliseconds. */
	repliedAt?: number;
	/** Settled by a reply written after a steer that the child's session never recorded. */
	unconfirmed?: boolean;
	/** User messages after the first, in order. */
	steering: Steering[];
	sessionFile?: string;
	/** What the session file says the child's session cost and which model wrote its last reply, as of this read. Left out when it says neither. */
	metrics?: Metrics;
}

interface Message {
	role: string;
	text: string;
	stopReason?: string;
	errorMessage?: string;
	at?: number;
}

const failed = (reason: string, noSession = false): Verdict => ({ status: "failed", reason, noSession, steering: [] });

/** The verdict with a failure the session file does not show, such as a child that is gone. */
export const failedWith = (verdict: Verdict, reason: string): Verdict => ({
	status: "failed",
	reason,
	steering: verdict.steering,
	sessionFile: verdict.sessionFile,
	...(verdict.metrics ? { metrics: verdict.metrics } : {}),
});

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
}

/**
 * Everything the extension types into a child, in either host, goes in an envelope that starts with `<`. The child's
 * input then never reads it as a shell command (`!`), a slash command (`/`), a file (`@`) or an option (`-`). A steer
 * names the round it starts, so the child's file shows which steers it took in.
 */
export const envelope = (kind: "task" | "steer", text: string, round?: number) =>
	`<subagent-${kind} from="parent"${round === undefined ? "" : ` round="${round}"`}>${text}</subagent-${kind}>`;

/**
 * A steer carries the envelope. In the App hc also wraps what it sends in `<hc from=...>`, so any such message is shown as
 * the parent's too, though only the envelope says it is this extension's steer. In the TUI nothing but the envelope
 * counts, because a person can type anything into the tab.
 */
function classify(text: string, host: Host): Steering {
	const wrapped = host === "app" ? /^\s*<hc\s+from=[^>]*>([\s\S]*)<\/hc>\s*$/.exec(text) : null;
	const inner = (wrapped?.[1] ?? text).trim();
	const steer = /^<subagent-steer from="parent"(?: round="(\d+)")?>([\s\S]*)<\/subagent-steer>$/.exec(inner);
	if (steer) return { source: "parent", text: steer[2].trim(), ...(steer[1] === undefined ? { untagged: true } : { round: Number(steer[1]) }) };
	return wrapped ? { source: "parent", text: inner } : { source: "human", text: text.trim() };
}

/** When a session entry was written, in milliseconds. */
function writtenAt(entry: Record<string, unknown>, message: Record<string, unknown>): number | undefined {
	const stamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	if (!Number.isNaN(stamp)) return stamp;
	return typeof message.timestamp === "number" ? message.timestamp : undefined;
}

/** Judge a child from the text of its session JSONL. Pure. */
function evaluateSession(jsonl: string, host: Host): Verdict {
	// A complete append always ends in a newline, so a last line without one is still being written.
	const lines = jsonl.slice(0, jsonl.lastIndexOf("\n") + 1).split("\n");
	const messages: Message[] = [];
	let cost: number | undefined;
	let model: string | undefined;
	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			return failed(`session file is malformed (line ${index + 1} is not JSON)`);
		}
		if (!isRecord(entry)) continue;
		cost = withCostOf(cost, entry);
		if (entry.type !== "message" || !isRecord(entry.message) || typeof entry.message.role !== "string") continue;
		const { role, content, stopReason, errorMessage: error } = entry.message;
		if (role === "assistant") model = modelOf(entry.message) ?? model;
		messages.push({
			role,
			text: textOf(content),
			stopReason: typeof stopReason === "string" ? stopReason : undefined,
			errorMessage: typeof error === "string" ? error : undefined,
			at: writtenAt(entry, entry.message),
		});
	}

	return { ...judgeMessages(messages, host), ...(cost !== undefined || model ? { metrics: { ...(cost !== undefined ? { cost } : {}), ...(model ? { model } : {}) } } : {}) };
}

/** What the messages of a session say of the child, judged as `evaluateSession` reads them. Pure. */
function judgeMessages(messages: readonly Message[], host: Host): Verdict {
	const userAt = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
	// Pi writes the file a line at a time, so one with no user message yet is a child that has just begun.
	if (userAt.length === 0) return { status: "pending", steering: [] };
	const steering = userAt.slice(1).map((index) => classify(messages[index].text, host));
	const last = messages.at(-1);

	if (last?.role !== "assistant") return { status: "pending", steering };
	const detail = last.errorMessage;
	const repliedAt = last.at;
	switch (last.stopReason) {
		case "stop":
			return last.text.trim() === ""
				? { status: "failed", reason: "final reply has no text", steering, repliedAt }
				: { status: "complete", text: last.text, steering, repliedAt };
		case "error":
			return { status: "failed", reason: "child hit an error", detail, transient: true, steering, repliedAt };
		case "aborted":
			return { status: "failed", reason: "child turn was aborted", detail, steering, repliedAt };
		case "length":
			return { status: "failed", reason: "child stopped at its output length limit", detail, steering, repliedAt };
		default:
			return { status: "pending", steering };
	}
}

/** Read the child's single session JSONL and judge it. A missing or unreadable file is a failure, never a throw. */
export function checkSession(sessionDir: string, host: Host): Verdict {
	let file: string | undefined;
	try {
		file = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl")).sort().at(-1);
	} catch (error) {
		return failed(`cannot read session dir ${sessionDir}: ${errorMessage(error)}`);
	}
	if (!file) return failed(`no session file in ${sessionDir}`, true);
	const sessionFile = join(sessionDir, file);
	try {
		return { ...evaluateSession(readFileSync(sessionFile, "utf8"), host), sessionFile };
	} catch (error) {
		return failed(`cannot read ${sessionFile}: ${errorMessage(error)}`);
	}
}
