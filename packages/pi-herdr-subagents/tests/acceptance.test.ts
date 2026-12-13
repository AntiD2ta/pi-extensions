import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { checkSession, envelope, failedWith } from "../acceptance.ts";
import { MAX_MODEL } from "../metrics.ts";
import { assistant, type Entry, jsonl, message, sessionHeader as header, spent, tempDir, toolResult, toolUse, usage, user } from "./support.ts";

function session(t: TestContext, content: string): string {
	const dir = tempDir(t);
	writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_s1.jsonl"), content);
	return dir;
}

function check(t: TestContext, entries: Entry[], host: "app" | "tui" = "app") {
	return checkSession(session(t, jsonl([header, ...entries])), host);
}

test("a final assistant reply after the last user message is complete", (t) => {
	const verdict = check(t, [user("do it"), toolUse(), toolResult(), assistant("All done", "stop")]);
	assert.equal(verdict.status, "complete");
	assert.equal(verdict.text, "All done");
	assert.deepEqual(verdict.steering, []);
});

test("the reply is every text part of the final message, without thinking", (t) => {
	const final = message({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "thinking", thinking: "hmm", text: "private reasoning" }, { type: "text", text: "first" }, { type: "text", text: "second" }],
	});
	assert.equal(check(t, [user("q"), final]).text, "first\nsecond");
});

test("a task with no assistant message yet is pending", (t) => {
	assert.equal(check(t, [user("do it")]).status, "pending");
});

test("a turn that is still using tools is pending", (t) => {
	assert.equal(check(t, [user("do it"), toolUse()]).status, "pending");
	assert.equal(check(t, [user("do it"), toolUse(), toolResult()]).status, "pending");
});

test("only the last message line counts: anything after the stop reply keeps it pending", (t) => {
	assert.equal(check(t, [user("do it"), assistant("done", "stop"), toolResult()]).status, "pending");
});

test("a provider error with nothing after it is failed, carries the error text apart from the reason, and may be retried", (t) => {
	const verdict = check(t, [user("do it"), assistant(undefined, "error", { errorMessage: "Request timed out." })]);
	assert.equal(verdict.status, "failed");
	assert.equal(verdict.reason, "child hit an error");
	assert.equal(verdict.detail, "Request timed out.", "the child's own words are kept apart, so a report can fence them");
	assert.equal(verdict.transient, true, "Pi may retry a provider error");
});

test("an aborted turn and a length cutoff are failed, with the error text apart from the reason", (t) => {
	const aborted = check(t, [user("do it"), assistant("partial", "aborted", { errorMessage: "stopped by the user" })]);
	assert.equal(aborted.status, "failed");
	assert.equal(aborted.reason, "child turn was aborted");
	assert.equal(aborted.detail, "stopped by the user");
	const length = check(t, [user("do it"), assistant("partial", "length", { errorMessage: "Request ran long." })]);
	assert.equal(length.status, "failed");
	assert.equal(length.reason, "child stopped at its output length limit");
	assert.equal(length.detail, "Request ran long.");
	assert.equal(aborted.transient ?? length.transient, undefined, "neither is retried");
});

test("a failure with no error text has no detail", (t) => {
	assert.equal(check(t, [user("do it"), assistant("partial", "aborted")]).detail, undefined);
});

test("a transient provider error before a good reply is still complete", (t) => {
	const verdict = check(t, [user("do it"), assistant(undefined, "error", { errorMessage: "overloaded" }), assistant("recovered", "stop")]);
	assert.equal(verdict.status, "complete");
	assert.equal(verdict.text, "recovered");
});

test("an error after a reply is failed", (t) => {
	const verdict = check(t, [user("do it"), assistant("done", "stop"), assistant(undefined, "error", { errorMessage: "late" })]);
	assert.equal(verdict.status, "failed");
	assert.equal(verdict.detail, "late");
});

test("a stop with no text is failed, not complete", (t) => {
	for (const empty of [undefined, "", "  \n"]) {
		const verdict = check(t, [user("do it"), assistant(empty, "stop")]);
		assert.equal(verdict.status, "failed", JSON.stringify(empty));
		assert.match(verdict.reason ?? "", /no text/);
	}
});

test("the latest user message decides: an old error does not count after a new steer", (t) => {
	const entries = [user("do it"), assistant(undefined, "error", { errorMessage: "boom" }), user("try again"), assistant("worked", "stop")];
	assert.equal(check(t, entries).status, "complete");
	assert.equal(check(t, entries.slice(0, 3)).status, "pending");
});

test("a finished child that is steered again is pending until it replies", (t) => {
	const verdict = check(t, [user("task"), assistant("first", "stop"), user("one more thing")]);
	assert.equal(verdict.status, "pending");
	assert.deepEqual(verdict.steering, [{ source: "human", text: "one more thing" }]);
});

test("a steer in the extension's envelope is the parent in either host, and anything else is the human", (t) => {
	const verdict = check(t, [
		user(envelope("task", "the task")),
		assistant("first", "stop"),
		user(envelope("steer", "also check src/x.ts", 1)),
		assistant("second", "stop"),
		user("please stop touching tests"),
		assistant("third", "stop"),
	]);
	assert.deepEqual(verdict.steering, [
		{ source: "parent", text: "also check src/x.ts", round: 1 },
		{ source: "human", text: "please stop touching tests" },
	]);
});

test("hc's own wrapper marks the parent too, with or without the envelope inside it", (t) => {
	const verdict = check(t, [
		user("task"),
		assistant("first", "stop"),
		user(`<hc from="t1w">${envelope("steer", "more", 2)}</hc>`),
		assistant("second", "stop"),
		user('<hc from="t1w">a note from another terminal</hc>'),
		assistant("third", "stop"),
	]);
	assert.deepEqual(verdict.steering, [
		{ source: "parent", text: "more", round: 2 },
		{ source: "parent", text: "a note from another terminal" },
	]);
});

test("an envelope that has no round, as an earlier version of the extension sent it, is marked so, and a bare hc wrapper is not an envelope at all", (t) => {
	const verdict = check(t, [
		user("task"),
		assistant("first", "stop"),
		user(`<hc from="t1w"><subagent-steer from="parent">old style</subagent-steer></hc>`),
		assistant("second", "stop"),
		user('<hc from="t9z">a note from another terminal</hc>'),
		assistant("third", "stop"),
	]);
	assert.deepEqual(verdict.steering, [
		{ source: "parent", text: "old style", untagged: true },
		{ source: "parent", text: "a note from another terminal" },
	]);
});

test("TUI: hc's wrapper is not the parent's, so a message that looks like one is the human, and only the envelope counts", (t) => {
	const verdict = check(
		t,
		[
			user("task"),
			assistant("first", "stop"),
			user(`<hc from="t1w">${envelope("steer", "pasted by a person", 1)}</hc>`),
			assistant("second", "stop"),
			user('<hc from="t1w">a note a person typed</hc>'),
			assistant("third", "stop"),
			user(envelope("steer", "the real one", 2)),
			assistant("fourth", "stop"),
		],
		"tui",
	);
	assert.deepEqual(verdict.steering, [
		{ source: "human", text: `<hc from="t1w">${envelope("steer", "pasted by a person", 1)}</hc>` },
		{ source: "human", text: '<hc from="t1w">a note a person typed</hc>' },
		{ source: "parent", text: "the real one", round: 2 },
	]);
});

test("each steer carries the round it was sent in, so one that never arrived cannot be mistaken for another", (t) => {
	const verdict = check(t, [
		user("task"),
		assistant("first", "stop"),
		user(envelope("steer", "same words", 1)),
		assistant("second", "stop"),
		user(envelope("steer", "same words", 3)),
		assistant("third", "stop"),
	]);
	assert.deepEqual(verdict.steering.map((message) => message.round), [1, 3]);
});

test("text a person typed is the human even when it repeats a steer word for word", (t) => {
	const verdict = check(t, [user("task"), assistant("first", "stop"), user(envelope("steer", "same text", 1)), assistant("second", "stop"), user("same text")]);
	assert.deepEqual(verdict.steering, [
		{ source: "parent", text: "same text", round: 1 },
		{ source: "human", text: "same text" },
	]);
});

test("the first user message is the task, enveloped or not", (t) => {
	assert.deepEqual(check(t, [user(envelope("task", "the task")), assistant("done", "stop")]).steering, []);
	assert.deepEqual(check(t, [user('<hc from="t1w">the task</hc>'), assistant("done", "stop")]).steering, []);
});

test("the envelope starts with < whatever the text starts with, so no input reads it as bash, a slash command, a file or an option", () => {
	for (const text of ["!rm -rf /", "/new", "@/etc/passwd", "-x", " leading space"]) {
		assert.ok(envelope("task", text).startsWith("<"), text);
		assert.equal(envelope("task", text), `<subagent-task from="parent">${text}</subagent-task>`);
		assert.equal(envelope("steer", text, 4), `<subagent-steer from="parent" round="4">${text}</subagent-steer>`);
	}
});

test("the final reply carries when it was written, so a steer that never landed can be told from an old reply", (t) => {
	const early = assistant("old", "stop", {});
	const late = assistant("new", "stop", {});
	early.timestamp = "2026-01-01T00:00:10.000Z";
	late.timestamp = "2026-01-01T00:05:00.000Z";
	assert.equal(check(t, [user("q"), early]).repliedAt, Date.parse("2026-01-01T00:00:10.000Z"));
	assert.equal(check(t, [user("q"), early, late]).repliedAt, Date.parse("2026-01-01T00:05:00.000Z"));
	assert.equal(check(t, [user("q")]).repliedAt, undefined);
});

test("unrelated entries are ignored and string content is accepted", (t) => {
	const entries: Entry[] = [
		{ type: "model_change", id: "a", provider: "p", modelId: "m" },
		message({ role: "user", content: "plain string task" }),
		{ type: "custom_message", customType: "x", content: "note" },
		assistant("ok", "stop"),
		{ type: "label", targetId: "a", label: "x" },
	];
	assert.equal(check(t, entries).status, "complete");
});

test("a complete line that is not JSON is a malformed session, reported as failed", (t) => {
	const dir = session(t, `${JSON.stringify(header)}\nthis is not json\n${JSON.stringify(user("q"))}\n`);
	const verdict = checkSession(dir, "app");
	assert.equal(verdict.status, "failed");
	assert.match(verdict.reason ?? "", /malformed.*line 2/);
});

test("a line still being written (no trailing newline) is ignored, not a failure", (t) => {
	const dir = session(t, `${jsonl([header, user("q")])}{"type":"message","message":{"role":"assis`);
	assert.equal(checkSession(dir, "app").status, "pending");
});

test("a session file with no user message yet is pending: the child has only just begun to write it", (t) => {
	for (const entries of [[], [assistant("hello", "stop")]]) {
		const verdict = check(t, entries);
		assert.equal(verdict.status, "pending");
		assert.equal(verdict.noSession, undefined);
	}
});

test("a missing session dir, an empty one, and garbage are failed with a reason and never throw", (t) => {
	const missing = checkSession(join(tempDir(t), "gone"), "app");
	assert.equal(missing.status, "failed");
	assert.match(missing.reason ?? "", /cannot read session dir/);
	const empty = checkSession(tempDir(t), "app");
	assert.equal(empty.status, "failed");
	assert.match(empty.reason ?? "", /no session file/);
	assert.equal(empty.noSession, true);
	assert.equal(checkSession(session(t, "{broken\n"), "app").status, "failed");
	assert.equal(checkSession(session(t, "\u0000\u0001\n"), "app").status, "failed");
});

test("with several session files the newest by name is used, and its path is reported", (t) => {
	const dir = tempDir(t);
	writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_old.jsonl"), jsonl([header, user("q")]));
	const newest = join(dir, "2026-01-02T00-00-00-000Z_new.jsonl");
	writeFileSync(newest, jsonl([header, user("q"), assistant("fresh", "stop")]));
	const verdict = checkSession(dir, "app");
	assert.equal(verdict.status, "complete");
	assert.equal(verdict.sessionFile, newest);
});

// What the file says the child's session cost. Pi's footer adds up the usage of replies, tool results, standalone usage entries, compactions and branch summaries.
const standalone = (used: Entry): Entry => ({ type: "usage", id: "u", kind: "cache_warm", provider: "anthropic", model: "claude-a", usage: used });
const compaction = (used: Entry): Entry => ({ type: "compaction", id: "c", summary: "s", firstKeptEntryId: "x", tokensBefore: 1, usage: used });
const branchSummary = (used: Entry): Entry => ({ type: "branch_summary", id: "b", fromId: "x", summary: "s", usage: used });
const toolResultUsing = (used: Entry): Entry =>
	message({ role: "toolResult", toolCallId: "c1", toolName: "subagent", content: [{ type: "text", text: "ok" }], isError: false, usage: used });

test("the child's cost is the total of its whole session, counted as Pi's footer counts it, and the tokens are not kept", (t) => {
	// The costs are powers of two, so that their sum is exact.
	const verdict = check(t, [
		user("do it"),
		assistant(undefined, "toolUse", spent("anthropic", "claude-a", usage(100, 20, 0.5, 1000, 50))),
		toolResultUsing(usage(5, 6, 0.25)),
		standalone(usage(0, 0, 0.125, 50_000, 0)),
		compaction(usage(300, 40, 0.0625, 0, 25)),
		branchSummary(usage(7, 8, 0.03125)),
		message({ role: "user", content: "a message of a person", usage: usage(9999, 9999, 99) }),
		assistant("done", "stop", spent("anthropic", "claude-a", usage(10, 10, 0.015625))),
	]);
	assert.equal(verdict.status, "complete", "the entries between the messages do not change the verdict");
	assert.deepEqual(verdict.metrics, { cost: 0.984375, model: "anthropic/claude-a" }, "what a person's message holds is not counted");
});

test("a cost the file does not hold is unknown, not zero, and a record that lacks a cost total is not counted", (t) => {
	const none = check(t, [user("do it"), assistant("done", "stop")]);
	assert.equal(none.metrics, undefined, "no cost and no model: nothing to say");

	const noTotal = check(t, [user("do it"), assistant("done", "stop", { usage: { ...usage(5, 1, 0), cost: { input: 1 } } })]);
	assert.equal(noTotal.metrics, undefined, "a cost with no total is not one");

	const partial = check(t, [user("do it"), assistant("done", "stop", { provider: "p", model: "m", usage: { input: 5, output: 1 } })]);
	assert.equal(partial.metrics?.cost, undefined);
	assert.equal("cost" in (partial.metrics ?? {}), false, "unknown is left out, so it cannot read as zero");

	const mixed = check(t, [user("do it"), assistant("x", "toolUse", spent("p", "m", usage(3, 4, 0.5))), assistant("done", "stop", { usage: { input: 5, output: 1 } })]);
	assert.equal(mixed.metrics?.cost, 0.5);

	const costOnly = check(t, [user("do it"), assistant("done", "stop", { usage: { cost: { total: 0.25 } } })]);
	assert.deepEqual(costOnly.metrics, { cost: 0.25 }, "the token counts are not read, so a record without them still has its cost");
});

test("the model is the one that wrote the last reply that names one, as provider/id", (t) => {
	const entries = [user("do it"), assistant("x", "toolUse", spent("anthropic", "claude-a", usage(1, 1, 0))), toolResult()];
	assert.equal(check(t, [...entries, assistant("done", "stop", spent("openrouter", "moonshotai/kimi-k3.1-pro", usage(1, 1, 0)))]).metrics?.model, "openrouter/moonshotai/kimi-k3.1-pro");
	assert.equal(check(t, [...entries, assistant("done", "stop")]).metrics?.model, "anthropic/claude-a", "a last reply that names none leaves the one before it");
	assert.equal(check(t, [user("do it"), assistant("done", "stop")]).metrics?.model, undefined);
});

test("a session whose replies name no model has a cost and no model, and a message that is not a reply never names one", (t) => {
	assert.deepEqual(check(t, [user("do it"), assistant("done", "stop", { usage: usage(3, 4, 0.5) })]).metrics, { cost: 0.5 });
	assert.deepEqual(check(t, [user("do it"), assistant("done", "stop", { usage: usage(3, 4, 0) })]).metrics, { cost: 0 }, "a cost of zero is a cost, and is not left out");
	const verdict = check(t, [user("do it"), assistant("x", "toolUse", spent("anthropic", "claude-a", usage(1, 1, 0))), message({ role: "toolResult", toolCallId: "c1", toolName: "read", content: [], isError: false, provider: "other", model: "m" })]);
	assert.equal(verdict.metrics?.model, "anthropic/claude-a");
	assert.equal(check(t, [user("do it"), assistant("done", "stop", { model: "m" })]).metrics, undefined, "a model with no provider is no name to give");
});

test("a model name is cut to a size, whatever the file says", (t) => {
	const model = check(t, [user("do it"), assistant("done", "stop", spent("p", "m".repeat(5000), usage(1, 1, 0)))]).metrics?.model ?? "";
	assert.ok(Buffer.byteLength(model) <= MAX_MODEL + Buffer.byteLength("…"), `${Buffer.byteLength(model)} bytes`);
	assert.ok(model.startsWith("p/mmm"), "the start is kept");
});

test("a verdict that is rebuilt as a failure keeps what the session said the child cost", (t) => {
	const verdict = check(t, [user("do it"), assistant("x", "toolUse", spent("anthropic", "claude-a", usage(3, 4, 0.5)))]);
	assert.equal(verdict.status, "pending");
	assert.deepEqual(failedWith(verdict, "gone").metrics, verdict.metrics);
	assert.equal(failedWith(verdict, "gone").metrics?.cost, 0.5);
});
