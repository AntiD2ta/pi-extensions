import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Host } from "./host.ts";
import { errorMessage, isRecord } from "./util.ts";

export interface Steering {
	source: "parent" | "human";
	text: string;
}

export interface Verdict {
	status: "complete" | "pending" | "failed";
	/** The final reply, when complete. */
	text?: string;
	/** Why it failed. */
	reason?: string;
	/** Failed only because the child has written no session file yet. */
	noSession?: boolean;
	/** User messages after the first, in order. */
	steering: Steering[];
	sessionFile?: string;
}

interface Message {
	role: string;
	text: string;
	stopReason?: string;
	errorMessage?: string;
}

const failed = (reason: string, noSession = false): Verdict => ({ status: "failed", reason, noSession, steering: [] });

/** The verdict with a failure the session file does not show, such as a child that is gone. */
export const failedWith = (verdict: Verdict, reason: string): Verdict => ({
	status: "failed",
	reason,
	steering: verdict.steering,
	sessionFile: verdict.sessionFile,
});

const normalize = (text: string) => text.replace(/\r\n?/g, "\n").trim();

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
}

/** App notes arrive wrapped in `<hc from=...>`. A TUI steer is known by the text the parent sent. */
function classify(text: string, host: Host, steers: readonly string[]): Steering {
	if (host === "app") {
		if (!/^\s*<hc\s+from=/.test(text)) return { source: "human", text: text.trim() };
		const inner = /^\s*<hc\b[^>]*>([\s\S]*)<\/hc>\s*$/.exec(text)?.[1];
		return { source: "parent", text: (inner ?? text).trim() };
	}
	const known = steers.some((steer) => normalize(steer) === normalize(text));
	return { source: known ? "parent" : "human", text: text.trim() };
}

/** Judge a child from the text of its session JSONL. Pure. */
function evaluateSession(jsonl: string, host: Host, steers: readonly string[] = []): Verdict {
	// A complete append always ends in a newline, so a last line without one is still being written.
	const lines = jsonl.slice(0, jsonl.lastIndexOf("\n") + 1).split("\n");
	const messages: Message[] = [];
	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			return failed(`session file is malformed (line ${index + 1} is not JSON)`);
		}
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || typeof entry.message.role !== "string") continue;
		const { role, content, stopReason, errorMessage: error } = entry.message;
		messages.push({
			role,
			text: textOf(content),
			stopReason: typeof stopReason === "string" ? stopReason : undefined,
			errorMessage: typeof error === "string" ? error : undefined,
		});
	}

	const userAt = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
	if (userAt.length === 0) return failed("session file has no user message");
	const steering = userAt.slice(1).map((index) => classify(messages[index].text, host, steers));
	const last = messages.at(-1);

	if (last?.role !== "assistant") return { status: "pending", steering };
	const detail = last.errorMessage ? `: ${last.errorMessage}` : "";
	switch (last.stopReason) {
		case "stop":
			return last.text.trim() === ""
				? { status: "failed", reason: "final reply has no text", steering }
				: { status: "complete", text: last.text, steering };
		case "error":
			return { status: "failed", reason: `child hit an error${detail}`, steering };
		case "aborted":
			return { status: "failed", reason: `child turn was aborted${detail}`, steering };
		case "length":
			return { status: "failed", reason: `child stopped at its output length limit${detail}`, steering };
		default:
			return { status: "pending", steering };
	}
}

/** Read the child's single session JSONL and judge it. A missing or unreadable file is a failure, never a throw. */
export function checkSession(sessionDir: string, host: Host, steers: readonly string[] = []): Verdict {
	let file: string | undefined;
	try {
		file = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl")).sort().at(-1);
	} catch (error) {
		return failed(`cannot read session dir ${sessionDir}: ${errorMessage(error)}`);
	}
	if (!file) return failed(`no session file in ${sessionDir}`, true);
	const sessionFile = join(sessionDir, file);
	try {
		return { ...evaluateSession(readFileSync(sessionFile, "utf8"), host, steers), sessionFile };
	} catch (error) {
		return failed(`cannot read ${sessionFile}: ${errorMessage(error)}`);
	}
}
