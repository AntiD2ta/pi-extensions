// What a report says of a child besides its reply: how long its round ran, what its session cost, and which model wrote its last reply.
import { clip, isRecord } from "./util.ts";

/** Longest model name a record, a reply, a row or a report shows, in bytes. */
export const MAX_MODEL = 100;

export interface Metrics {
	/** How long the round ran, in milliseconds: from its start to its reply, or to the report when there is none. Left out when the start is not known. */
	durationMs?: number;
	/** What the child's whole session has cost, in dollars. Left out when its file holds no cost, which is not the same as none spent. */
	cost?: number;
	/** The model that wrote the child's last reply, as `provider/id`, or else the one it was asked for. */
	model?: string;
}

const isNumber = (value: unknown): value is number => typeof value === "number";

/** The record of a session entry that holds the usage Pi's footer counts: a reply's or a tool result's message, or a `usage` entry, a compaction or a branch summary itself. */
function holderOf(entry: Record<string, unknown>): Record<string, unknown> | undefined {
	const { type, message } = entry;
	if (type === "message") return isRecord(message) && (message.role === "assistant" || message.role === "toolResult") ? message : undefined;
	return type === "usage" || type === "compaction" || type === "branch_summary" ? entry : undefined;
}

/** `total` and the cost of one session entry, counted as Pi's footer counts a session. An entry with none, or with a usage that has no cost total, adds nothing. */
export function withCostOf(total: number | undefined, entry: Record<string, unknown>): number | undefined {
	const used = holderOf(entry)?.usage;
	const cost = isRecord(used) && isRecord(used.cost) ? used.cost.total : undefined;
	return isNumber(cost) ? (total ?? 0) + cost : total;
}

/** The model that wrote a reply, as `provider/id`, or undefined when the message does not name both. */
export function modelOf({ provider, model }: Record<string, unknown>): string | undefined {
	return typeof provider === "string" && typeof model === "string" ? clip(`${provider}/${model}`, MAX_MODEL) : undefined;
}

/** Metrics as a session or a transcript holds them, with every field that is not what it should be left out. Undefined when they are not a record. */
export function readMetrics(value: unknown): Metrics | undefined {
	if (!isRecord(value)) return undefined;
	const { durationMs, cost, model } = value;
	return {
		...(isNumber(durationMs) ? { durationMs } : {}),
		...(isNumber(cost) ? { cost } : {}),
		...(typeof model === "string" ? { model } : {}),
	};
}
