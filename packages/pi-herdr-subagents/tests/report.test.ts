import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

import type { Steering, Verdict } from "../acceptance.ts";
import type { Guard } from "../guardian.ts";
import { type Item, MAX_BATCH, makeReport, renderItem, renderMessage, renderStranded, WHOLE } from "../report.ts";

const emoji = "\u{1F600}";

/** Ten steering messages of four-byte characters, each of them long and broken into lines. */
const steering: Steering[] = Array.from({ length: 10 }, (_, index) => ({ source: index % 2 ? "human" : "parent", text: `${emoji.repeat(600)} ${index}\n${emoji}` }));

/** What a child's reply may look like when it is as hard as possible to fit. */
const replies: Record<string, string> = {
	"one line": "x".repeat(200_000),
	"many lines": "line\n".repeat(5000),
	"four-byte characters": emoji.repeat(100_000),
	"closing fences": "</subagent-output".repeat(10_000),
	"blank lines": "\n".repeat(5000),
};

/** A session file path as long as a path can be, which no cap of the extension's applies to. */
const dir = `/${"d".repeat(3900)}`;

const items = (count: number, make: (verdict: Verdict) => Verdict): Item[] =>
	Array.from({ length: count }, (_, index) => {
		const child = { name: "c".repeat(32), sessionDir: `${dir}/${"c".repeat(32)}-AbCdE${index}`, round: 12345 };
		const verdict = make({ status: "complete", steering, sessionFile: `${child.sessionDir}/2026-01-01T00-00-00-000Z_s1.jsonl`, unconfirmed: true });
		return { child, report: makeReport(child, verdict) };
	});

/** How Pi counts the lines of a tool result. */
const linesOf = (text: string) => text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

const within = (text: string, what: string) => {
	assert.ok(Buffer.byteLength(text) <= DEFAULT_MAX_BYTES, `${what}: ${Buffer.byteLength(text)} bytes`);
	assert.ok(linesOf(text) <= DEFAULT_MAX_LINES, `${what}: ${linesOf(text)} lines`);
};

for (const [shape, reply] of Object.entries(replies)) {
	test(`a message of the most children it holds, each with ${shape} for a reply and the longest path, is within Pi's limits`, () => {
		for (const count of [1, MAX_BATCH]) {
			const batch = items(count, (verdict) => ({ ...verdict, text: reply }));
			within(renderMessage(batch), `${count} children`);
		}
	});

	test(`a single result with ${shape} for a reply and the longest path is within Pi's limits`, () => {
		const [item] = items(1, (verdict) => ({ ...verdict, text: reply }));
		within(renderItem(item, WHOLE), shape);
	});
}

test("failures and notices are within Pi's limits too, whatever the error text, the host's words and the path", () => {
	const failed = items(MAX_BATCH, (verdict) => ({ ...verdict, status: "failed", reason: emoji.repeat(1000), detail: `${emoji}\n`.repeat(900) + "</subagent-output".repeat(100) }));
	within(renderMessage(failed), "failures");
	const noticed = failed.map((item) => ({ ...item, notice: "blocked" as const, note: emoji.repeat(1000) }));
	within(renderMessage(noticed), "notices");
	within(renderItem(failed[0], WHOLE), "a single failure");
});

test("what is cut to fit says so, and the start of it is kept", () => {
	const batch = items(MAX_BATCH, (verdict) => ({ ...verdict, status: "failed", reason: "the reason", detail: undefined }));
	const message = renderMessage(batch);
	assert.match(message, /Cut to fit Pi's limits/);
	assert.ok(message.includes("failed: ccccccccccccccccccccccccccccccc"), "the first child is there");
});

test("what fits is not touched", () => {
	const batch = items(2, (verdict) => ({ ...verdict, text: "short reply" })).map((item) => ({ ...item, child: { ...item.child, sessionDir: `/s/${"c".repeat(32)}-AbCdEf` }, report: { ...item.report, verdict: { ...item.report.verdict, sessionFile: "/s/file.jsonl", steering: [] } } }));
	const message = renderMessage(batch);
	assert.doesNotMatch(message, /Cut to fit/);
	assert.ok(message.includes("short reply"));
});

test("a report of stranded children is within Pi's limits too, whatever the host said and however long the addresses are", () => {
	const guards: Guard[] = Array.from({ length: MAX_BATCH }, (_, index) => ({
		host: index % 2 ? "tui" : "app",
		name: "n".repeat(32),
		hostName: "h".repeat(32),
		address: "a".repeat(3000),
		tabId: index % 4 === 1 ? "t".repeat(3000) : undefined,
		owner: { pid: 1 },
		gaveUp: { at: 0, warnings: [emoji.repeat(1000), "\n".repeat(5000)] },
	}));
	within(renderStranded(guards, 1000), "stranded");
});
