import assert from "node:assert/strict";
import crypto from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { envelope } from "../acceptance.ts";
import { childOf, type Harness, harness, hostNameOf, newSession, startParams, untilGuarded, untilUnguarded, withoutNode } from "./harness.ts";
import { anotherPi, bounded, setEnv, touch, until, user, writeSession } from "./support.ts";

const piArgs = (sessionDir: string, extra: string[] = [], tools: string[] = ["--tools", "read,grep,find,ls"], approve = "--no-approve") => [
	"--model", "provider/model",
	"--thinking", "high",
	approve,
	"--name", "review",
	"--session-dir", sessionDir,
	...tools,
	"--no-skills", "--no-prompt-templates", "--no-extensions",
	...extra,
];

test("App: start runs a background child under the caller and records its address", async (t) => {
	const h = harness(t, "app");
	const result = await h.call(startParams);
	const child = childOf(result);

	assert.deepEqual(h.calls(), [[
		"hc", "run", "--bg", "--json", "--name", child.hostName, "--cwd", h.cwd, "--no-notify", "--",
		"pi", ...piArgs(child.sessionDir, ["-e", h.paths.childExtension]),
		envelope("task", "Review src/x.ts"),
	]]);
	assert.equal(child.host, "app");
	assert.equal(child.address, "t-review");
	assert.equal(child.workspaceId, undefined, "the App has no workspaces");
	assert.equal(child.outlive, false);
	assert.equal(child.status, "pending");
	assert.deepEqual(child.tools, ["read", "grep", "find", "ls"]);
	assert.deepEqual(child.steers, []);
	assert.equal(result.details.action, "start");
	assert.match(result.content[0].text, /Started "review"/);
	assert.match(result.content[0].text, /t-review/);
	assert.ok(result.content[0].text.includes(child.sessionDir));
	assert.match(result.content[0].text, /Its result will arrive as a subagent-result message; do not poll\./);
});

for (const [host, harnessName] of [["app", "Herdr App"], ["tui", "Herdr TUI"]] as const) {
	test(`${host}: the reply to start names the harness and the model the child runs on`, async (t) => {
		const h = harness(t, host);
		const { text } = (await h.call(startParams)).content[0];
		assert.match(text, new RegExp(`^Started "review" on [^\\n]*?\\. Harness: ${harnessName}\\. Model: provider/model\\. Tools: read,grep,find,ls\\. Session dir: `));
	});
}

test("a tool result keeps the child as it was, not as it becomes", async (t) => {
	const h = harness(t, "app");
	const started = await h.call(startParams);
	await h.call({ action: "steer", name: "review", message: "more" });
	assert.deepEqual(childOf(started).steers, []);
	assert.equal(childOf(started).round, 0);
});

test("App: the session dir is a fresh dir in the agent dir, named for the child, and the child cwd defaults to the caller's", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call(startParams));
	assert.equal(dirname(child.sessionDir), join(h.agentDir, "subagents", "session-1"));
	assert.match(basename(child.sessionDir), /^review-[A-Za-z0-9]{6}$/);
	assert.ok(existsSync(child.sessionDir));
	assert.equal(child.cwd, h.cwd);
	const second = childOf(await h.call({ ...startParams, name: "other" }));
	assert.notEqual(second.sessionDir, child.sessionDir);
	await untilGuarded(h, child.hostName);
	await untilGuarded(h, second.hostName);
	assert.equal(statSync(join(h.agentDir, "subagents", ".guard")).mode & 0o777, 0o700, "in a private dir under the agent dir");
});

test("each parent session has its own folder of children, and the same name twice gets two dirs", async (t) => {
	const h = harness(t, "app");
	const first = childOf(await h.call(startParams));
	const other = h.load({ session: newSession("session-2") });
	const second = childOf(await other.call(startParams));
	assert.equal(dirname(first.sessionDir), join(h.agentDir, "subagents", "session-1"));
	assert.equal(dirname(second.sessionDir), join(h.agentDir, "subagents", "session-2"));
	assert.notEqual(basename(first.sessionDir), basename(second.sessionDir));
});

test("App: a relative cwd resolves against the caller's cwd", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, cwd: "packages/x" }));
	assert.equal(child.cwd, join(h.cwd, "packages", "x"));
	assert.deepEqual(h.calls()[0].slice(6, 8), ["--cwd", join(h.cwd, "packages", "x")]);
});

test("a cwd that starts with ~/ is expanded", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, cwd: "~/proj" }));
	assert.equal(child.cwd, join(process.env.HOME ?? "", "proj"));
});

test("App: launches add --no-notify, because the extension owns the wake", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await h.call({ ...startParams, name: "keeper", outlive: true });
	for (const argv of h.calls()) {
		assert.ok(argv.indexOf("--no-notify") > 0 && argv.indexOf("--no-notify") < argv.indexOf("--"), argv.join(" "));
	}
});

test("start hands the child to a background monitor right away", async (t) => {
	const h = harness(t, "app");
	await h.call(startParams);
	await until(() => h.waits().length >= 1);
	assert.deepEqual(h.waits()[0], ["hc", "wait", "t-review", "--json", "--timeout", "240"]);
});

test("App: outlive adds --outlive-parent", async (t) => {
	const h = harness(t, "app");
	const result = await h.call({ ...startParams, outlive: true });
	assert.equal(childOf(result).outlive, true);
	assert.deepEqual(h.calls()[0].slice(0, 11), ["hc", "run", "--bg", "--json", "--name", childOf(result).hostName, "--cwd", h.cwd, "--no-notify", "--outlive-parent", "--"]);
});

test("extensions load in order: child extensions, then profile extensions; skills follow", async (t) => {
	const h = harness(t, "app");
	const skill = join(h.cwd, "skills", "x");
	touch(join(skill, "SKILL.md"));
	const child = childOf(await h.call({ ...startParams, profiles: ["repository", "research", "classifier"], skills: ["skills/x"] }));
	const argv = h.calls()[0];
	assert.deepEqual(argv.slice(argv.indexOf("--no-extensions") + 1, -1), [
		"-e", h.paths.childExtension,
		"-e", h.paths.researchExtension,
		"-e", "builtin:codemode",
		"--skill", skill,
	]);
	assert.deepEqual(child.tools, ["read", "grep", "find", "ls", "web_search", "fetch_content", "codemode"]);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a start that passes extensions is refused, because a child's extensions come from the profile file alone`, async (t) => {
		const h = harness(t, host);
		const requested = touch(join(h.cwd, "mine.ts"));
		await assert.rejects(h.call({ ...startParams, extensions: [requested] }), /"extensions" parameter was removed.*profile file/);
		assert.deepEqual(h.calls(), [], "nothing was started");
		assert.deepEqual(h.sessionDirs(), [], "and no session dir is left behind");
		assert.deepEqual(h.guardians(), []);
		assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
	});
}

/** Pi's saved decisions, in the agent dir, naming folders by their real paths. */
const saveTrust = (agentDir: string, decisions: Record<string, boolean | null>) => writeFileSync(join(agentDir, "trust.json"), JSON.stringify(decisions));

for (const host of ["app", "tui"] as const) {
	test(`${host}: a child is started with --approve in a folder Pi has a saved yes for, and with --no-approve otherwise`, async (t) => {
		const h = harness(t, host);
		const cwd = realpathSync(h.cwd);
		const flag = () => h.calls().flat().filter((arg) => arg === "--approve" || arg === "--no-approve");

		await h.call({ ...startParams, name: "none" });
		assert.deepEqual(flag(), ["--no-approve"], "no trust.json at all");

		saveTrust(h.agentDir, { [cwd]: true });
		const before = h.calls().length;
		await h.call({ ...startParams, name: "yes" });
		assert.deepEqual(h.calls().slice(before).flat().filter((arg) => arg === "--approve" || arg === "--no-approve"), ["--approve"]);

		saveTrust(h.agentDir, { [cwd]: false });
		const next = h.calls().length;
		await h.call({ ...startParams, name: "no" });
		assert.deepEqual(h.calls().slice(next).flat().filter((arg) => arg === "--approve" || arg === "--no-approve"), ["--no-approve"]);
	});

	test(`${host}: it is the child's folder that counts, and the closest entry for it or a parent decides`, async (t) => {
		const h = harness(t, host);
		const cwd = realpathSync(h.cwd);
		mkdirSync(join(cwd, "a", "b"), { recursive: true });
		const decide = async (decisions: Record<string, boolean | null>, child: string) => {
			saveTrust(h.agentDir, decisions);
			const before = h.calls().length;
			await h.call({ ...startParams, name: child, cwd: "a/b" });
			await h.call({ action: "stop", name: child });
			return h.calls().slice(before).flat().filter((arg) => arg === "--approve" || arg === "--no-approve")[0];
		};

		assert.equal(await decide({ [cwd]: true }, "parent"), "--approve", "the caller's folder is a parent of the child's");
		assert.equal(await decide({ [cwd]: true, [join(cwd, "a")]: false }, "closer"), "--no-approve", "a closer entry says no");
		assert.equal(await decide({ [cwd]: true, [join(cwd, "a", "b")]: null }, "skipped"), "--approve", "a null entry is skipped");
		assert.equal(await decide({ [join(cwd, "a", "b")]: true }, "own"), "--approve", "its own entry");
		assert.equal(await decide({ [join(cwd, "a", "b", "c")]: true }, "below"), "--no-approve", "an entry for a folder below it says nothing");
	});

	test(`${host}: a child starts in the real path of its folder, the one its trust was looked up by, not in the link it was asked for`, async (t) => {
		const h = harness(t, host);
		const real = realpathSync(h.cwd);
		const link = join(dirname(real), "link");
		symlinkSync(real, link);
		saveTrust(h.agentDir, { [real]: true });

		const child = childOf(await h.call({ ...startParams, cwd: link }));

		const argv = h.calls()[0];
		assert.equal(argv[argv.indexOf("--cwd") + 1], real, "the host is told the real path");
		assert.equal(child.cwd, real);
		assert.ok(h.calls().flat().includes("--approve"), "and it is the folder that was trusted");
	});

	test(`${host}: a trust store that cannot be read, or is malformed, trusts no folder`, async (t) => {
		const h = harness(t, host);
		const cwd = realpathSync(h.cwd);
		const approve = async (store: string, child: string) => {
			writeFileSync(join(h.agentDir, "trust.json"), store);
			const before = h.calls().length;
			await h.call({ ...startParams, name: child });
			await h.call({ action: "stop", name: child });
			return h.calls().slice(before).flat().filter((arg) => arg === "--approve" || arg === "--no-approve")[0];
		};
		assert.equal(await approve(JSON.stringify({ [cwd]: true }), "good"), "--approve");
		assert.equal(await approve("{not json", "broken"), "--no-approve");
		assert.equal(await approve(JSON.stringify({ [cwd]: true, other: "yes" }), "odd"), "--no-approve", "one value that is not yes, no or null spoils the whole store");
		assert.equal(await approve(JSON.stringify([cwd]), "array"), "--no-approve");
	});
}

test("empty profiles start a child with no tools", async (t) => {
	const h = harness(t, "app");
	const child = childOf(await h.call({ ...startParams, profiles: [] }));
	const argv = h.calls()[0];
	assert.ok(argv.includes("--no-tools"));
	assert.ok(!argv.includes("--tools"));
	assert.deepEqual(child.tools, []);
	assert.match((await h.call({ action: "list" })).content[0].text, /tools: none/);
});

// Text a child's input would act on if it came first: a bullet or option, a file, a bash command, a slash command.
const risky = ["- check the list\n- then report", "--help", "@/etc/passwd", "!rm -rf /", "/new"];

for (const task of risky) {
	test(`App: the task ${JSON.stringify(task)} reaches the child inside the envelope, so it is read as text`, async (t) => {
		const h = harness(t, "app");
		await h.call({ ...startParams, task });
		assert.equal(h.calls()[0].at(-1), `<subagent-task from="parent">${task}</subagent-task>`);
		assert.notEqual(h.calls()[0].at(-2), "--", "the dash rule is no longer needed");
	});

	test(`TUI: the task ${JSON.stringify(task)} is typed inside the envelope, so it is not a command`, async (t) => {
		const h = harness(t, "tui");
		await h.call({ ...startParams, task });
		const prompt = h.calls().find((call) => call[2] === "prompt");
		assert.equal(prompt?.at(-1), `<subagent-task from="parent">${task}</subagent-task>`);
		assert.equal(prompt?.length, 5, "no -- before the text either");
	});
}

test("TUI: start opens an unfocused tab, names it for the child, starts pi in its pane, then prompts the task", async (t) => {
	const h = harness(t, "tui");
	const result = await h.call(startParams);
	const child = childOf(result);

	assert.deepEqual(h.calls(), [
		["herdr", "tab", "create", "--workspace", "w1", "--cwd", h.cwd, "--label", child.hostName, "--no-focus"],
		["herdr", "tab", "rename", "w1:t-review", "review"],
		["herdr", "agent", "start", child.hostName, "--kind", "pi", "--pane", "w1:p-review", "--timeout", "120000", "--", ...piArgs(child.sessionDir, ["-e", h.paths.childExtension])],
		["herdr", "agent", "prompt", child.hostName, envelope("task", "Review src/x.ts")],
	]);
	assert.equal(child.host, "tui");
	assert.equal(child.tabId, "w1:t-review");
	assert.equal(child.paneId, "w1:p-review");
	assert.equal(child.workspaceId, "w1", "the workspace its tab was made in, which a Pi that adopts it later goes by");
	assert.equal(child.address, undefined);
	assert.match(result.content[0].text, /w1:t-review/);
});

test("TUI: outlive changes nothing on the command line", async (t) => {
	const h = harness(t, "tui");
	const child = childOf(await h.call({ ...startParams, outlive: true }));
	assert.equal(child.outlive, true);
	assert.equal(h.calls().length, 4);
});

test("TUI: a tab that cannot be renamed is no failed start: the child runs, the reply says what the host answered, and the rename is asked once", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab rename", { code: 1, stderr: "server busy\n" });

	const result = await h.call(startParams);

	assert.equal(childOf(result).status, "pending");
	assert.match(result.content[0].text, /Started "review"[^\n]*\nNote: the tab keeps the label review-[0-9a-f]{16}: herdr tab rename failed: server busy$/);
	assert.deepEqual(h.calls().map((call) => call.slice(1, 3).join(" ")), ["tab create", "tab rename", "agent start", "agent prompt"]);
	await untilGuarded(h, childOf(result).hostName);
});

test("TUI: a rename the host never answers is given up on, as a failed one is: the reply says so and the child starts", async (t) => {
	const h = harness(t, "tui");
	const gate = h.hosts.gate("rename");
	h.hosts.respond("herdr tab rename", { gate });

	// The rename has its own deadline, so this ends by it. A failed assertion must not leave the start held, because the test's cleanup waits for it.
	let result;
	try {
		result = await bounded(h.call(startParams));
	} finally {
		h.hosts.open(gate);
	}

	assert.equal(childOf(result).status, "pending");
	assert.match(result.content[0].text, /Started "review"[^\n]*\nNote: the tab keeps the label review-[0-9a-f]{16}: herdr tab rename failed: killed by SIGTERM$/);
	assert.deepEqual(h.calls().map((call) => call.slice(1, 3).join(" ")), ["tab create", "tab rename", "agent start", "agent prompt"]);
	await untilGuarded(h, childOf(result).hostName);
});

test("TUI: HERDR_BIN_PATH picks the herdr binary and no workspace flag is sent without HERDR_WORKSPACE_ID", async (t) => {
	const h = harness(t, "tui");
	setEnv(t, { HERDR_BIN_PATH: h.hosts.extraBinary("my-herdr"), HERDR_WORKSPACE_ID: undefined });
	const child = childOf(await h.call(startParams));
	assert.equal(child.workspaceId, undefined);
	const calls = h.calls();
	assert.deepEqual(calls.map((call) => call[0]), ["my-herdr", "my-herdr", "my-herdr", "my-herdr"]);
	assert.deepEqual(calls[0], ["my-herdr", "tab", "create", "--cwd", h.cwd, "--label", child.hostName, "--no-focus"]);
});

test("TUI: the workspace the host made the tab in is the child's when none was asked for", async (t) => {
	const h = harness(t, "tui");
	setEnv(t, { HERDR_WORKSPACE_ID: undefined });
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w7:t-review", workspace_id: "w7" }, root_pane: { pane_id: "w7:p-review" } } }) });

	const child = childOf(await h.call(startParams));

	assert.ok(!h.calls()[0].includes("--workspace"), "none was asked for");
	assert.equal(child.workspaceId, "w7");
	assert.equal(h.session.children().at(-1)?.[1].workspaceId, "w7", "and the session keeps it");
});

test("TUI: a workspace that was asked for is the one the child's tab was made in", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review", workspace_id: "w1" }, root_pane: { pane_id: "w1:p-review" } } }) });

	assert.equal(childOf(await h.call(startParams)).workspaceId, "w1");
});

test("TUI: a name must start with a letter", async (t) => {
	const h = harness(t, "tui");
	await assert.rejects(h.call({ ...startParams, name: "1review" }), /Herdr agent names must start with a letter/);
	assert.deepEqual(h.calls(), []);
});

test("App: a name may start with a digit", async (t) => {
	const h = harness(t, "app");
	assert.equal(childOf(await h.call({ ...startParams, name: "1review" })).name, "1review");
});

const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
	["no name", { name: undefined }, /start requires name/],
	["an uppercase name", { name: "Review" }, /invalid name "Review"/],
	["a name with a space", { name: "re view" }, /invalid name/],
	["a name that starts with a dash", { name: "-review" }, /invalid name/],
	["a name over 32 characters", { name: "a".repeat(33) }, /invalid name/],
	["no task", { task: undefined }, /start requires task/],
	["an empty task", { task: "" }, /start requires task/],
	["no model", { model: undefined }, /start requires model/],
	["no thinking level", { thinking: undefined }, /start requires thinking/],
	["no profiles", { profiles: undefined }, /start requires profiles \(use \[\] for no tools\)/],
	["an unknown profile", { profiles: ["repository", "nope"] }, /unknown profile "nope"\. Valid profiles: advisor, repository, research, classifier/],
	["a missing skill", { skills: ["/missing/skill"] }, /skill not found: \/missing\/skill/],
];

for (const host of ["app", "tui"] as const) {
	for (const [label, change, message] of invalid) {
		test(`${host}: start refuses ${label} before touching the host`, async (t) => {
			const h = harness(t, host);
			await assert.rejects(h.call({ ...startParams, ...change }), message);
			assert.deepEqual(h.calls(), []);
			assert.deepEqual(h.guardians(), []);
			assert.deepEqual(h.sessionDirs(), [], "no session dir is left behind");
			assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
		});
	}
}

const busy = { code: 1, stderr: "server busy\n" };

for (const host of ["app", "tui"] as const) {
	test(`${host}: a guardian that cannot be started fails the start before the host makes anything, and leaves nothing behind`, async (t) => {
		const h = harness(t, host);
		withoutNode(t, h);

		await assert.rejects(h.call(startParams), /cannot guard "review" \(review-[0-9a-f]{16}\): its guardian could not be started/);

		assert.deepEqual(h.calls(), [], "the host was asked nothing, so nothing was made");
		assert.deepEqual(h.sessionDirs(), []);
		assert.deepEqual(h.guardians(), []);
		assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
	});
}

/** What the host answers to the request that makes the child, and the commands that remove it once it is made. */
const made = {
	app: { request: "hc run", answer: { address: "t-review" }, removal: "hc rm", removed: [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]] },
	tui: { request: "herdr tab create", answer: { result: { tab: { tab_id: "w1:t-review" }, root_pane: { pane_id: "w1:p-review" } } }, removal: "herdr tab close", removed: [["herdr", "tab", "close", "w1:t-review"]] },
} as const;

/**
 * Start a child, and while the host is making it, let its guardian die and leave Pi no node to start another with: the guardian the
 * extension asks for once it knows where the host holds the child cannot be started. Resolves with the outcome of the start.
 */
async function startWhereGuardianDies(t: TestContext, h: Harness, host: "app" | "tui") {
	const held = h.hosts.gate("made");
	h.hosts.respond(made[host].request, { gate: held, stdout: JSON.stringify(made[host].answer) });
	const starting = h.call(startParams);
	// A failed assertion must not leave the host holding the start, because the test's cleanup waits for it.
	try {
		await until(() => h.calls().length === 1);
		const hostName = hostNameOf(h.calls());
		await untilGuarded(h, hostName);
		for (const pid of h.guardians(hostName)) process.kill(pid, "SIGKILL");
		await untilUnguarded(h, hostName);
		withoutNode(t, h);
	} finally {
		h.hosts.open(held);
	}
	return starting;
}

for (const host of ["app", "tui"] as const) {
	test(`${host}: a guardian that cannot be started once the host has made the child fails the start, and what the host made is removed`, async (t) => {
		const h = harness(t, host);

		await assert.rejects(bounded(startWhereGuardianDies(t, h, host)), /cannot guard "review" \(review-[0-9a-f]{16}\): its guardian could not be started/);

		assert.deepEqual(h.calls().slice(1), made[host].removed, "the host is asked to remove what it made");
		assert.deepEqual(h.sessionDirs(), []);
		assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
	});

	test(`${host}: when the host cannot remove it either, the error says what is left and how to remove it by hand, because no guardian could be started`, async (t) => {
		const h = harness(t, host);
		h.hosts.respond(made[host].removal, busy);

		const error = await bounded(startWhereGuardianDies(t, h, host)).then(
			() => assert.fail("the start succeeded"),
			(failure: Error) => failure.message,
		);

		assert.match(error, /cannot guard "review" \(review-[0-9a-f]{16}\): its guardian could not be started with node \(exit 9\)\. Rolling back left something behind, and no guardian could be started to remove it \(its guardian could not be started with node \(exit 9\)\): .*server busy/);
		const commands = host === "app" ? "hc kill t-review, then hc rm t-review" : `herdr agent send-keys ${hostNameOf(h.calls())} ctrl+d, then herdr tab close w1:t-review`;
		assert.ok(error.endsWith(`Remove it by hand: ${commands}`), error);
		assert.doesNotMatch(error, /keeps trying/, "no guardian is promised");
	});
}

test("TUI: an outlive child whose failed start could not be rolled back, when no guardian can be started for what is left, says what is left and how to remove it by hand", async (t) => {
	const h = harness(t, "tui");
	withoutNode(t, h);
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	h.hosts.respond("herdr tab close", busy);

	const error = await bounded(h.call({ ...startParams, outlive: true })).then(
		() => assert.fail("the start succeeded"),
		(failure: Error) => failure.message,
	);

	assert.match(error, /herdr agent start failed: .*agent_not_ready.*\. Rolling back left something behind, and no guardian could be started to remove it \(its guardian could not be started with node \(exit 9\)\): herdr tab close failed: server busy\. Remove it by hand: /);
	assert.ok(error.endsWith(`herdr agent send-keys ${hostNameOf(h.calls())} ctrl+d, then herdr tab close w1:t-review`), error);
	assert.doesNotMatch(error, /keeps trying/, "no guardian is promised");
});

/** From now until the test ends no guard can be written: where the directory of the guards belongs there is a file. */
function withoutGuardDir(h: Harness) {
	mkdirSync(join(h.agentDir, "subagents"), { recursive: true });
	writeFileSync(join(h.agentDir, "subagents", ".guard"), "");
}

for (const host of ["app", "tui"] as const) {
	test(`${host}: an outlive child whose failed start could not be rolled back, when its guard cannot be written either, still says what is left and how to remove it by hand`, async (t) => {
		const h = harness(t, host);
		withoutGuardDir(h);
		h.hosts.respond(host === "app" ? "hc run" : "herdr agent start", host === "app" ? { stdout: "started" } : { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
		h.hosts.respond(made[host].removal, busy);

		const error = await bounded(h.call({ ...startParams, outlive: true })).then(
			() => assert.fail("the start succeeded"),
			(failure: Error) => failure.message,
		);

		assert.match(error, /Rolling back left something behind, and no guardian could be started to remove it \(.*\): .*server busy\. Remove it by hand: /);
		const hostName = hostNameOf(h.calls());
		const commands = host === "app" ? `hc kill ${hostName}, then hc rm ${hostName}` : `herdr agent send-keys ${hostName} ctrl+d, then herdr tab close w1:t-review`;
		assert.ok(error.endsWith(`Remove it by hand: ${commands}`), error);
		assert.doesNotMatch(error, /keeps trying/, "no guardian is promised");
	});
}

test("a start that finds the guard of its host name held by another Pi is refused before the host makes anything, and never lets that Pi's guard go: its guardian still ends the child", async (t) => {
	const h = harness(t, "app");
	// The host name's chance is fixed, so that the guard another Pi holds can be the one this start would make.
	const hostName = "review-0123456789abcdef";
	const real = crypto.randomBytes;
	t.mock.method(crypto, "randomBytes", (size: number) => (size === 8 ? Buffer.from("0123456789abcdef", "hex") : real(size)));
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const other = await anotherPi(t, { host: "app", name: "review", hostName, address: "t-review" }, 50);
	await until(() => h.guardians(hostName).length === 1);
	const [theirs] = h.guardians(hostName);

	await assert.rejects(h.call(startParams), /cannot guard "review" \(review-0123456789abcdef\): its guard names another Pi as its owner/);

	assert.deepEqual(h.calls(), [], "the host was asked nothing");
	assert.deepEqual(h.guardians(hostName), [theirs], "and the guardian of the other Pi is still the one that serves the child");
	other.kill();
	await until(() => h.calls().length === 2);
	assert.deepEqual(h.calls(), [["hc", "kill", "t-review"], ["hc", "rm", "t-review"]], "so that Pi's child is still ended once it is gone");
});

test("a missing profile-file child extension refuses the start and names the path", async (t) => {
	const h = harness(t, "app");
	rmSync(h.paths.childExtension);
	await assert.rejects(h.call(startParams), new RegExp(`extension not found: ${h.paths.childExtension.replaceAll("/", "\\/")}`));
	assert.deepEqual(h.calls(), []);
});

for (const host of ["app", "tui"] as const) {
	test(`${host}: a name that is already running is refused, and free again after stop`, async (t) => {
		const h = harness(t, host);
		await h.call(startParams);
		await assert.rejects(h.call(startParams), /"review" is already running/);
		await h.call({ action: "stop", name: "review" });
		assert.equal(childOf(await h.call(startParams)).name, "review");
	});
}

test("App: when hc run fails the error carries its message and no child is left behind", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { code: 1, stderr: "name already in use\n" });
	await assert.rejects(h.call(startParams), /hc run failed: name already in use/);
	assert.deepEqual(h.sessionDirs(), [], "the session dir was empty, so it is removed");
	await untilUnguarded(h, hostNameOf(h.calls()));
	assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
});

test("a failing host command reports stderr first, then stdout, then the exit code", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { code: 1, stdout: "from stdout", stderr: "from stderr" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: from stderr");
	h.hosts.respond("hc run", { code: 1, stdout: "from stdout" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: from stdout");
	h.hosts.respond("hc run", { code: 2 });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: exit 2");
});

test("App: a task with a NUL byte, which no command line can hold, fails the start as a failed `hc run`, and leaves nothing behind", async (t) => {
	const h = harness(t, "app");
	await assert.rejects(bounded(h.call({ ...startParams, task: "check a\0b" })), /hc run failed: .*null bytes/);
	assert.deepEqual(h.calls(), [], "no command could be run");
	assert.deepEqual(h.sessionDirs(), []);
	await untilUnguarded(h);
});

test("TUI: a task with a NUL byte fails the start as a failed `herdr agent prompt`, and the tab is closed", async (t) => {
	const h = harness(t, "tui");
	await assert.rejects(bounded(h.call({ ...startParams, task: "check a\0b" })), /herdr agent prompt failed: .*null bytes/);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.sessionDirs(), []);
	await untilUnguarded(h);
});

test("App: an answer without an address kills and removes the possibly started terminal by name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { stdout: "started" });
	await assert.rejects(h.call(startParams), /returned no address/);
	const hostName = h.calls()[0][h.calls()[0].indexOf("--name") + 1];
	assert.match(hostName, /^review-[0-9a-f]{16}$/);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]]);
	assert.deepEqual(h.sessionDirs(), []);
});

test("App: a terminal the cleanup does not find does not hide the start error", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { stdout: "started" });
	h.hosts.respond("hc kill", { code: 3, stderr: "not found\n" });
	h.hosts.respond("hc rm", { code: 3, stderr: "not found\n" });
	await assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run returned no address: started");
	const hostName = h.calls()[0][h.calls()[0].indexOf("--name") + 1];
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName]], "the removal is tried even when the kill found nothing");
});

test("App: a failed start keeps a session dir that holds a partial session", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("run");
	h.hosts.respond("hc run", { gate, code: 1, stderr: "boom\n" });
	const failed = assert.rejects(h.call(startParams), /hc run failed: boom/);
	await until(() => h.sessionDirs().length === 1);
	const [dir] = h.sessionDirs();
	// The child got far enough to write its session before the host reported the failure.
	const file = writeSession(dir, [user("task")]);
	h.hosts.open(gate);
	await bounded(failed);
	assert.deepEqual(h.sessionDirs(), [dir]);
	assert.ok(existsSync(file));
});

test("App: a failed start does not trip over a session dir that is already gone", async (t) => {
	const h = harness(t, "app");
	const gate = h.hosts.gate("run");
	h.hosts.respond("hc run", { gate, code: 1, stderr: "boom\n" });
	const failed = assert.rejects(h.call(startParams), (error: Error) => error.message === "hc run failed: boom");
	await until(() => h.sessionDirs().length === 1);
	rmSync(h.sessionDirs()[0], { recursive: true });
	h.hosts.open(gate);
	await bounded(failed);
	assert.deepEqual(h.sessionDirs(), []);
});

test("TUI: when herdr agent start fails the tab is closed and no child is left behind", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_not_ready/);
	assert.deepEqual(h.calls().map((call) => call.slice(0, 3)).slice(2), [["herdr", "agent", "start"], ["herdr", "tab", "close"]]);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.sessionDirs(), []);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

// The rollback closes the tab through the same cleanup the child's end uses, which never throws and tolerates a tab that is gone.
test("TUI: a tab that is already gone when a failed agent start is rolled back does not hide the start error", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	h.hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });
	await assert.rejects(h.call(startParams), (error: Error) => /herdr agent start failed: .*agent_not_ready/.test(error.message) && !/guardian/.test(error.message));
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

test("TUI: a tab that is already gone when an unusable tab answer is rolled back does not hide the start error", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review" } } }) });
	h.hosts.respond("herdr tab close", { code: 1, stderr: '{"error":{"code":"tab_not_found"}}' });
	await assert.rejects(h.call(startParams), /herdr tab create returned no tab and pane ids/);
	assert.deepEqual(h.calls().slice(1), [["herdr", "tab", "close", "w1:t-review"]]);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

const closes = (h: Harness) => h.calls().filter((call) => call[2] === "close").length;

test("TUI: a tab that cannot be closed when a failed agent start is rolled back stays guarded, and the guardian closes it once the host lets it", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	h.hosts.respond("herdr tab close", [busy, busy, {}]);

	await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_not_ready[\s\S]*a guardian keeps trying to remove it[\s\S]*herdr tab close failed: server busy/);
	const hostName = hostNameOf(h.calls());
	await untilGuarded(h, hostName);
	assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/, "though it is no child of the session");

	await until(() => closes(h) === 3);
	await untilUnguarded(h, hostName);
	assert.deepEqual(h.sessionDirs(), []);
});

test("TUI: a tab that cannot be closed when an unusable tab answer is rolled back is guarded and closed the same way", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr tab create", { stdout: JSON.stringify({ result: { tab: { tab_id: "w1:t-review" } } }) });
	h.hosts.respond("herdr tab close", [busy, {}]);

	await assert.rejects(h.call(startParams), /herdr tab create returned no tab and pane ids[\s\S]*a guardian keeps trying to remove it[\s\S]*server busy/);

	await until(() => closes(h) === 2);
	assert.deepEqual(h.calls().filter((call) => call[2] === "close"), [["herdr", "tab", "close", "w1:t-review"], ["herdr", "tab", "close", "w1:t-review"]]);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

test("TUI: an outlive child whose failed start could not be rolled back is guarded too, since nobody asked for what is left", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", { code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' });
	h.hosts.respond("herdr tab close", [busy, {}]);

	await assert.rejects(h.call({ ...startParams, outlive: true }), /a guardian keeps trying to remove it/);

	await until(() => closes(h) === 2);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

test("App: a terminal that cannot be removed when a start with no address is rolled back stays guarded, and the guardian removes it by name", async (t) => {
	const h = harness(t, "app");
	h.hosts.respond("hc run", { stdout: "started" });
	h.hosts.respond("hc rm", [{ code: 1, stderr: "the terminal is still running\n" }, {}]);

	await assert.rejects(h.call(startParams), /hc run returned no address: started[\s\S]*a guardian keeps trying to remove it[\s\S]*hc rm failed: the terminal is still running/);
	const hostName = hostNameOf(h.calls());
	await untilGuarded(h, hostName);

	await untilUnguarded(h, hostName);
	assert.deepEqual(h.calls().slice(1), [["hc", "kill", hostName], ["hc", "rm", hostName], ["hc", "kill", hostName], ["hc", "rm", hostName]]);
});

/** What herdr says while the new tab's shell is not ready yet. */
const paneBusy = (attempt: number) => ({
	code: 1,
	stderr: JSON.stringify({ error: { code: "agent_pane_busy", message: `agent target pane w1:p-review is not an available shell (attempt ${attempt})` } }),
});
const startCalls = (h: Harness) => h.calls().filter((call) => call[2] === "start").length;

test("TUI: a pane whose shell is not ready is asked again, and the child starts once it is", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [paneBusy(1), paneBusy(2), {}]);
	const child = childOf(await h.call(startParams));
	assert.deepEqual(h.calls().map((call) => call.slice(0, 3)), [
		["herdr", "tab", "create"],
		["herdr", "tab", "rename"],
		["herdr", "agent", "start"],
		["herdr", "agent", "start"],
		["herdr", "agent", "start"],
		["herdr", "agent", "prompt"],
	]);
	assert.equal(child.status, "pending");
	await untilGuarded(h, child.hostName);
});

test("TUI: a pane that stays busy fails the start with the last error, and the tab is closed", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [1, 2, 3, 4, 5, 6].map(paneBusy));
	await assert.rejects(h.call(startParams), /herdr agent start failed: .*agent_pane_busy.*\(attempt 5\)/);
	assert.equal(startCalls(h), 5, "five attempts and no more");
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	assert.deepEqual(h.sessionDirs(), []);
	await untilUnguarded(h, hostNameOf(h.calls()));
	assert.match((await h.call({ action: "list" })).content[0].text, /No subagents/);
});

test("TUI: an error other than a busy pane is not retried", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [{ code: 1, stderr: '{"error":{"code":"agent_not_ready"}}' }, {}]);
	await assert.rejects(h.call(startParams), /agent_not_ready/);
	assert.equal(startCalls(h), 1);
});

test("TUI: a start that succeeded is not asked again, whatever its output says", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent start", [{ stdout: '{"note":"agent_pane_busy a moment ago"}' }, paneBusy(2)]);
	await h.call(startParams);
	assert.equal(startCalls(h), 1);
});

test("TUI: an abort while the pane is busy ends the wait, starts nothing more, and closes the tab", async (t) => {
	const h = harness(t, "tui", { timing: { retryMs: 60_000 } });
	h.hosts.respond("herdr agent start", paneBusy(1));
	const controller = new AbortController();
	const aborted = assert.rejects(h.call(startParams, controller.signal), /abort/i);
	await until(() => startCalls(h) === 1);
	controller.abort();
	await bounded(aborted);
	assert.equal(startCalls(h), 1);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
	await untilUnguarded(h, hostNameOf(h.calls()));
});

test("TUI: when the prompt fails the tab is closed too", async (t) => {
	const h = harness(t, "tui");
	h.hosts.respond("herdr agent prompt", { code: 1, stderr: "agent_blocked" });
	await assert.rejects(h.call(startParams), /herdr agent prompt failed: agent_blocked/);
	assert.deepEqual(h.calls().at(-1), ["herdr", "tab", "close", "w1:t-review"]);
});

for (const [label, answer, closed] of [
	["no ids", {}, []],
	["no pane id", { result: { tab: { tab_id: "w1:t-review" } } }, [["herdr", "tab", "close", "w1:t-review"]]],
	["no tab id", { result: { root_pane: { pane_id: "w1:p-review" } } }, []],
] as const) {
	test(`TUI: a tab answer with ${label} stops the start before any agent runs, and closes a tab that was made`, async (t) => {
		const h = harness(t, "tui");
		h.hosts.respond("herdr tab create", { stdout: JSON.stringify(answer) });
		await assert.rejects(h.call(startParams), /herdr tab create returned no tab and pane ids/);
		assert.equal(h.calls().filter((call) => call[2] === "start").length, 0, "no agent runs");
		assert.deepEqual(h.calls().slice(1), closed);
	});
}
