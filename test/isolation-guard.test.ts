import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

test("the outer world is removed afterwards and the caller's NODE_OPTIONS survive", () => {
	const { status, output } = guarded(["-e", "console.log(process.env.HOME, process.env.NODE_OPTIONS)"], { NODE_OPTIONS: "--max-old-space-size=512" });
	const [home, options] = output.split("\n")[0].split(" ", 2);

	assert.equal(status, 0, output);
	assert.equal(existsSync(home), false);
	assert.equal(options, "--max-old-space-size=512");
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
