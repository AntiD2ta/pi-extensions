import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const guardDir = join(dirname(fileURLToPath(import.meta.url)), "isolation-guard");
const fixtures = join(guardDir, "fixtures");
const reload = join(fixtures, "reload.ts");
const touch = join(fixtures, "touch.ts");

// NODE_TEST_CONTEXT is dropped so the nested node --test runs report on their own, not to this run.
function runGuard(command: string[], env: NodeJS.ProcessEnv = {}) {
	const result = spawnSync(process.execPath, ["--experimental-strip-types", join(guardDir, "guard.ts"), ...command], {
		encoding: "utf8",
		env: { ...process.env, NODE_TEST_CONTEXT: undefined, ...env },
		timeout: 120_000,
	});
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

// Runs `node --experimental-strip-types <nodeArgs>` under the guard.
const guarded = (nodeArgs: string[], env?: NodeJS.ProcessEnv) =>
	runGuard([process.execPath, "--experimental-strip-types", ...nodeArgs], env);

// A fixture that leaks on purpose must not run against the machine it is on. The stand-in HOME and
// agent dir keep even a fixture that fails to refuse away from the real ones. NODE_OPTIONS is dropped
// so that running this file under the guard does not preload the recorder into them.
for (const fixture of [reload, touch]) {
	for (const [situation, guardEnv] of [
		["without the guard's environment", undefined],
		["with HOME outside the seeded world", JSON.stringify({ outer: join(tmpdir(), "pi-guard-elsewhere") })],
	]) {
		test(`${basename(fixture)} refuses to run ${situation}`, (t) => {
			const standIn = mkdtempSync(join(tmpdir(), "guard-stand-in-"));
			t.after(() => rmSync(standIn, { recursive: true, force: true }));
			const result = spawnSync(process.execPath, ["--experimental-strip-types", ...(fixture === reload ? ["--test"] : []), fixture], {
				encoding: "utf8",
				env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: undefined, PI_ISOLATION_GUARD: guardEnv, HOME: standIn, PI_CODING_AGENT_DIR: join(standIn, "agent"), FIXTURE_CALL: "fs.existsSync(dir)" },
				timeout: 120_000,
			});

			assert.notEqual(result.status, 0, `${result.stdout}${result.stderr}`);
			assert.match(`${result.stdout}${result.stderr}`, /only through the isolation guard/);
		});
	}
}

test("a suite that isolates HOME and project trust passes", () => {
	const { status, output } = guarded(["--test", reload], { FIXTURE_HOME: "temp", FIXTURE_TRUST: "untrusted" });

	assert.equal(status, 0, output);
	assert.match(output, /stayed out of the outer HOME/);
});

test("a resource loader reload under the outer HOME fails the suite and names the code that made it", () => {
	const { status, output } = guarded(["--test", reload], { FIXTURE_HOME: "outer", FIXTURE_TRUST: "untrusted" });

	assert.notEqual(status, 0, output);
	assert.match(output, /^outer HOME \(/m);
	assert.match(output, /reload\.ts/);
});

test("a trusted project makes the reload read an ancestor .agents/skills and fails the suite", () => {
	const { status, output } = guarded(["--test", reload], { FIXTURE_HOME: "temp", FIXTURE_TRUST: "trusted" });

	assert.notEqual(status, 0, output);
	assert.match(output, /^ancestor \.agents\/skills \(/m);
});

test("an untrusted project still reads the ancestor AGENTS.md while context discovery is on, and fails the suite", () => {
	const { status, output } = guarded(["--test", reload], { FIXTURE_HOME: "temp", FIXTURE_TRUST: "untrusted", FIXTURE_CONTEXT: "on" });

	assert.notEqual(status, 0, output);
	assert.match(output, /^ancestor AGENTS\.md \(/m);
	assert.match(output, /reload\.ts/);
	// The nearest ancestor comes last. Under an outer guard the outer world's file comes first.
	assert.match(output, /CONTEXT_FILES=\[[^\]]*"[^"]*\/pi-guard-[^"/]+\/AGENTS\.md"\]/);
});

for (const call of [
	"fs.readFileSync(dir + '/settings.json')",
	"fs.readdirSync(dir)",
	"fs.promises.readFile(dir + '/settings.json')",
	"fs.readFileSync(new URL('file://' + dir + '/settings.json'))",
	"fs.writeFileSync(dir + '/vibes.txt', 'x')",
	"fs.renameSync(scratch, dir + '/moved.json')",
	"fs.promises.readFile(new URL('file://' + dir + '/settings.json'))",
	"fs.statSync({ href: 'file://' + dir + '/settings.json', protocol: 'file:', pathname: dir + '/settings.json', hostname: '' })",
	"fs.readFileSync(Buffer.from(dir + '/settings.json'))",
	"fs.readFileSync(new Uint8Array(Buffer.from(dir + '/settings.json')))",
	"fs.promises.readFile(Buffer.from(dir + '/settings.json'))",
	"fs.renameSync(scratch, Buffer.from(dir + '/moved.json'))",
	"fs.realpathSync.native(dir)",
	"fs.realpath.native(dir, () => {})",
]) {
	test(`${call} in the agent dir fails the suite while a test file loads`, () => {
		const { status, output } = guarded([touch], { FIXTURE_CALL: call });

		assert.notEqual(status, 0, output);
		assert.match(output, /^PI_CODING_AGENT_DIR \(/m);
	});
}

test("a path that fs rejects is passed through, so existsSync still answers false", () => {
	const { status, output } = guarded([touch], { FIXTURE_CALL: "fs.existsSync(new URL('file://remote-host/x')) === false || process.exit(7)" });

	assert.equal(status, 0, output);
});

for (const call of [
	"fs.existsSync(process.env.MCP_OAUTH_DIR + '/sha256-abc/tokens.json')",
	"fs.rmSync(process.env.MCP_OAUTH_DIR + '/sha256-abc', { recursive: true, force: true })",
]) {
	test(`${call} fails the suite, as the adapter's legacy token import and removal do`, () => {
		const { status, output } = guarded([touch], { FIXTURE_CALL: call });

		assert.notEqual(status, 0, output);
		assert.match(output, /^MCP_OAUTH_DIR \(/m);
	});
}

// The adapter merges <cwd>/.mcp.json and <cwd>/.pi/mcp.json into its config and starts the eager servers
// they declare, whatever the project trust. A suite whose cwd is inside the checkout must not look there.
for (const call of [
	"fs.existsSync(checkout + '/.mcp.json')",
	"fs.existsSync(checkout + '/.pi/mcp.json')",
	"fs.existsSync(checkout + '/packages/some-package/.mcp.json')",
	"fs.readFileSync(checkout + '/packages/some-package/.pi/mcp.json', 'utf8')",
]) {
	test(`${call} fails the suite, as a project MCP config read from the checkout does`, () => {
		const { status, output } = guarded([touch], { FIXTURE_CALL: call });

		assert.notEqual(status, 0, output);
		assert.match(output, /^checkout project MCP config \(/m);
	});
}

test("a file that only ends in .mcp.json, and a project config outside the checkout, are not watched", () => {
	const call = "[fs.existsSync(checkout + '/not.mcp.json'), fs.existsSync(checkout + '/.pi/mcp.json.bak'), fs.existsSync(scratch.replace('scratch.json', '.mcp.json')), fs.existsSync(scratch.replace('scratch.json', '.pi/mcp.json'))]";
	const { status, output } = guarded([touch], { FIXTURE_CALL: call });

	assert.equal(status, 0, output);
});

test("a sibling of a seeded directory is not a seeded location", () => {
	const { status, output } = guarded([touch], { FIXTURE_CALL: "fs.existsSync(dir + '-sibling/settings.json')" });

	assert.equal(status, 0, output);
});

test("a preload that clears PI_CODING_AGENT_DIR keeps the load-time read away from the outer agent dir", () => {
	const args = ["--import", join(fixtures, "isolate.ts"), "--test", touch];
	const call = "fs.existsSync(dir + '/settings.json')";

	assert.equal(guarded(args, { FIXTURE_CALL: call }).status, 0);
	assert.notEqual(guarded(args, { FIXTURE_CALL: call, FIXTURE_CLEAR_AGENT_DIR: "0" }).status, 0);
});

test("the same call from the same place counts once, and from two places counts twice", () => {
	const once = guarded([touch], { FIXTURE_CALL: "[1, 2, 3].map(() => fs.existsSync(dir + '/settings.json'))" });
	const twice = guarded([touch], { FIXTURE_CALL: "[fs.existsSync(dir + '/settings.json'), fs.existsSync(dir + '/settings.json')]" });

	assert.match(once.output, /distinct accesses: 1\)/);
	assert.match(twice.output, /distinct accesses: 2\)/);
});

test("an access made only by code outside the checkout is not the suite's, as with npm reading ~/.npmrc", () => {
	const { status, output } = guarded(["-e", "require('node:fs').existsSync(process.env.HOME + '/.npmrc')"]);

	assert.equal(status, 0, output);
});

test("the seeded world sits under the caller's TMPDIR, spaces included, and is removed afterwards", (t) => {
	const parent = mkdtempSync(join(tmpdir(), "guard tmp with spaces-"));
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	const script = [
		"const fs = require('node:fs'), path = require('node:path');",
		"console.log(JSON.stringify({ home: process.env.HOME, options: process.env.NODE_OPTIONS,",
		"  seeded: fs.existsSync(path.join(process.env.HOME, '.agents', 'skills', 'outer-home', 'SKILL.md')) }));",
	].join("\n");
	const { status, output } = guarded(["-e", script], { NODE_OPTIONS: "--max-old-space-size=512", TMPDIR: parent });
	const seen = JSON.parse(output.split("\n")[0]) as { home: string; options: string; seeded: boolean };
	const world = dirname(seen.home);

	assert.equal(status, 0, output);
	assert.equal(dirname(world), realpathSync(parent));
	assert.match(basename(world), /^pi-guard-/);
	assert.equal(seen.seeded, true);
	assert.equal(seen.options, `--max-old-space-size=512 --import=${pathToFileURL(join(guardDir, "recorder.mjs")).href}`);
	assert.equal(existsSync(world), false);
});

test("a failing suite keeps its own exit status", () => {
	assert.equal(guarded(["-e", "process.exit(3)"]).status, 3);
});

test("a missing command fails with usage, and one that cannot start fails with its error", () => {
	const missing = runGuard([]);
	const unknown = runGuard(["no-such-command-for-the-guard"]);

	assert.equal(missing.status, 2);
	assert.match(missing.output, /usage/);
	assert.equal(unknown.status, 1);
	assert.match(unknown.output, /cannot run no-such-command-for-the-guard/);
});
