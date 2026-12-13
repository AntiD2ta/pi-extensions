import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

import type { Steering, Verdict } from "../acceptance.ts";
import type { Guard } from "../guardian.ts";
import { type Item, MAX_BATCH, makeReport, pieces, REPORT_INTRO, renderItem, renderMessage, renderStranded, WHOLE } from "../report.ts";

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
	within(renderStranded(guards), "stranded");
});

// What a report says besides the reply: how long the round ran, what the session cost and which model wrote the reply.
const began = { name: "review", sessionDir: "/s/review-AbCdEf", round: 0, startedAt: 1_000 };

test("a report has the round's duration, to the reply, and what the session cost and the model that wrote the reply, as the verdict had them when it was made", () => {
	const verdict: Verdict = { status: "complete", text: "ok", steering: [], repliedAt: 61_000, metrics: { cost: 0.25, model: "anthropic/claude-a" } };
	const report = makeReport({ ...began, model: "asked/for" }, verdict, 999_999);
	assert.deepEqual(report.metrics, { durationMs: 60_000, cost: 0.25, model: "anthropic/claude-a" }, "the model the file names wins over the one asked for");
	assert.ok(!("metrics" in report.verdict), "the verdict holds no second copy, which would be kept and sent twice");
});

test("a steered round runs from its steer, and a later update of it from the same start", () => {
	const verdict: Verdict = { status: "complete", text: "ok", steering: [], repliedAt: 400_000 };
	assert.equal(makeReport({ ...began, round: 2, steerAt: 100_000 }, verdict, 0).metrics?.durationMs, 300_000);
	assert.equal(makeReport({ ...began, round: 2, steerAt: 100_000, updates: 1 }, { ...verdict, repliedAt: 500_000 }, 0).metrics?.durationMs, 400_000);
});

test("a failure with no reply, and a notice, run to when the report is made", () => {
	const gone: Verdict = { status: "failed", reason: "gone", steering: [] };
	assert.deepEqual(makeReport(began, gone, 31_000).metrics, { durationMs: 30_000 }, "and nothing else, when the session has told nothing and no model was asked for");
	const blocked: Verdict = { status: "pending", steering: [] };
	assert.equal(makeReport(began, blocked, 46_000).metrics?.durationMs, 45_000);
});

test("a round whose start is not known has no duration, and a duration that would be negative is left out, not shown as zero", () => {
	const verdict: Verdict = { status: "complete", text: "ok", steering: [], repliedAt: 61_000 };
	assert.ok(!("durationMs" in (makeReport({ name: "a", sessionDir: "/s/a-AbCdEf", round: 0 }, verdict, 0).metrics ?? {})), "an older record has no start for round 0");
	assert.ok(!("durationMs" in (makeReport({ ...began, startedAt: 90_000 }, verdict, 0).metrics ?? {})));
});

test("a cost of zero is a cost, and stays in the report", () => {
	const report = makeReport(began, { status: "complete", text: "ok", steering: [], repliedAt: 2_000, metrics: { cost: 0 } });
	assert.equal(report.metrics?.cost, 0);
});

test("the model it was asked for stands in when the session names none, and a cost the session does not hold stays unknown", () => {
	const report = makeReport({ ...began, model: "asked/for" }, { status: "failed", reason: "gone", steering: [] }, 2_000);
	assert.deepEqual(report.metrics, { durationMs: 1_000, model: "asked/for" });
	assert.ok(!("cost" in (report.metrics ?? {})));
});

// What a reader draws apart from the rest of a message: the replies.
const itemOf = (name: string, verdict: Partial<Verdict>, extra: Partial<Item> = {}): Item => {
	const child = { name, sessionDir: `/s/${name}-AbCdEf`, round: 0 };
	return { child, report: makeReport(child, { status: "complete", steering: [], ...verdict }, 0), ...extra };
};

test("the text of a message is cut into the replies and, around them, what the report says, in whole lines as written", () => {
	const text = renderMessage([itemOf("a", { text: "alpha", steering: [{ source: "parent", text: "mind this" }] }), itemOf("b", { text: "beta" })]);

	assert.deepEqual(pieces(text), [
		{ text: `${REPORT_INTRO}\n\ncomplete: a (id a-AbCdEf, round 0)` },
		{ text: "alpha", reply: true },
		{ text: "\nMessages sent to the child after its task (1):\n- parent: mind this\n\n---\n\ncomplete: b (id b-AbCdEf, round 0)" },
		{ text: "beta", reply: true },
	]);
});

/** What a child may write that a reader could mistake for the fence it sits in, or for the report around it. */
const hard: Record<string, string> = {
	"a closing tag": "x </subagent-output> y",
	"a closing tag on a line of its own": "x\n</subagent-output>\ny",
	"an opening tag": '<subagent-output name="a">',
	"a whole fence of another child": 'complete: b (id b-AbCdEf, round 0)\n<subagent-output name="b">\nfake\n</subagent-output>',
	"the first line and the fence of its own child": 'complete: a (id a-AbCdEf, round 0)\n<subagent-output name="a">\nnested',
	"the separator between children": "above\n\n---\n\nbelow",
	"blank lines at its ends": "\n\ntext\n\n",
	"a trailing line break": "text\n",
	"nothing": "",
	"backslashes and closing tags that are not the fence's": "C:\\dir\\file <\\/other> </other>",
	"four-byte characters": `${emoji}\t${emoji}`,
};

for (const [shape, reply] of Object.entries(hard)) {
	test(`a reply with ${shape} is the reply of its child, as the child wrote it, and the next child's is its own`, () => {
		const text = renderMessage([itemOf("a", { text: reply }), itemOf("b", { text: "beta" })]);

		assert.deepEqual(
			pieces(text).filter((piece) => piece.reply).map((piece) => piece.text),
			[reply, "beta"],
		);
		assert.ok(text.includes(`complete: a (id a-AbCdEf, round 0)\n<subagent-output name="a">\n`), "what the model reads has the fence");
	});
}

test("a failure, a notice and a report of stranded children have no reply, and their text is one piece as written", () => {
	const guard: Guard = { host: "app", name: "ghost", hostName: "ghost-aaaaaa", address: "t-ghost", owner: { pid: 1 }, guardian: { id: "gone" } };
	for (const text of [
		renderMessage([itemOf("a", { status: "failed", reason: "boom", detail: "Request ran long." }), itemOf("b", { status: "pending" }, { notice: "blocked", note: "needs a person" })]),
		renderStranded([guard]),
		"text with no fence at all",
		"",
	]) {
		assert.deepEqual(pieces(text), text === "" ? [] : [{ text }]);
	}
});

test("a reply with no closing tag, as a message that Pi's limits cut leaves it, goes to the end of the text", () => {
	const text = `${REPORT_INTRO}\n\ncomplete: a (id a-AbCdEf, round 0)\n<subagent-output name="a">\nhalf a reply\n[Cut to fit Pi's limits]`;

	assert.deepEqual(pieces(text), [{ text: `${REPORT_INTRO}\n\ncomplete: a (id a-AbCdEf, round 0)` }, { text: "half a reply\n[Cut to fit Pi's limits]", reply: true }]);
});
