import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { agentDir, buildPiArgs, capabilityArgs, loadProfileFile, resolveProfiles } from "../profiles.ts";
import { setEnv, tempDir, touch, useProfiles, WAIT_MS } from "./support.ts";

const cli = fileURLToPath(new URL("../t3-sync.ts", import.meta.url));

// The shape of a real T3 settings.json: launchArgs is one string, and the base instance may have no config.
const settings = {
	defaultModelSelection: { instanceId: "pi", model: "default" },
	projectSettingsFolded: true,
	providerInstances: {
		pi: { driver: "pi", enabled: true },
		antigravity: { driver: "antigravity", enabled: true },
		"pi-repository": {
			driver: "pi",
			displayName: "Pi · Repository",
			enabled: true,
			config: { launchArgs: "--tools read,grep,find,ls --no-extensions" },
		},
	},
	trailingKey: "kept",
};

function setup(t: TestContext, options: { settings?: unknown; extension?: string } = {}) {
	const t3Home = tempDir(t, "herdr-subagents-t3-");
	const settingsPath = join(t3Home, "userdata", "settings.json");
	mkdirSync(join(t3Home, "userdata"));
	const text = `${JSON.stringify(options.settings ?? settings, null, 2)}\n`;
	writeFileSync(settingsPath, text);
	const web = options.extension ?? touch(join(tempDir(t, "herdr-subagents-ext-"), "pi-web-access", "index.ts"));
	useProfiles(t, {
		childExtensions: ["/not/used/by/t3.ts"],
		profiles: {
			advisor: { tools: [] },
			repository: { tools: ["read", "grep", "find", "ls"] },
			research: { tools: ["web_search", "fetch_content", "source_check", "get_search_content"], extensions: [web] },
			classifier: { tools: ["read", "codemode"], extensions: ["builtin:codemode"] },
			implementation: { tools: ["read", "grep", "find", "ls", "edit", "write"] },
			shell: { tools: ["bash"] },
		},
		t3: {
			base: "pi",
			instances: {
				"pi-advisor": ["advisor"],
				"pi-repository": ["repository"],
				"pi-research": ["repository", "research"],
				"pi-classifier": ["classifier"],
				"pi-implementation-bash": ["implementation", "shell"],
			},
		},
	});
	setEnv(t, { T3CODE_HOME: t3Home });
	return { t3Home, settingsPath, text, web, backups: () => readdirSync(join(t3Home, "userdata")).filter((name) => name.startsWith("settings.json.bak-")) };
}

function run(...args: string[]) {
	// The command ends by itself. One that does not fails the test, as any wait in the suite does, and does not hang the run.
	const result = spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args], { encoding: "utf8", env: process.env, timeout: WAIT_MS });
	return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

// A T3 child finds skills and prompt templates like any session, so it is fixed only in its tools and extensions.
const lean = "--no-extensions";

test("dry run prints the instances it would write and writes nothing", (t) => {
	const s = setup(t);
	const result = run("--dry-run");
	assert.equal(result.code, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), {
		"pi-advisor": { driver: "pi", displayName: "Pi · Advisor", enabled: true, config: { launchArgs: `--no-tools ${lean}` } },
		"pi-repository": { driver: "pi", displayName: "Pi · Repository", enabled: true, config: { launchArgs: `--tools read,grep,find,ls ${lean}` } },
		"pi-research": {
			driver: "pi",
			displayName: "Pi · Repository + Research",
			enabled: true,
			config: { launchArgs: `--tools read,grep,find,ls,web_search,fetch_content,source_check,get_search_content ${lean} -e ${s.web}` },
		},
		"pi-classifier": { driver: "pi", displayName: "Pi · Classifier", enabled: true, config: { launchArgs: `--tools read,codemode ${lean} -e builtin:codemode` } },
		"pi-implementation-bash": {
			driver: "pi",
			displayName: "Pi · Implementation + Shell",
			enabled: true,
			config: { launchArgs: `--tools read,grep,find,ls,edit,write,bash ${lean}` },
		},
	});
	assert.equal(readFileSync(s.settingsPath, "utf8"), s.text);
	assert.deepEqual(s.backups(), []);
});

test("sync writes every instance, leaves other instances and keys alone, and backs up the original", (t) => {
	const s = setup(t);
	const result = run();
	assert.equal(result.code, 0, result.stderr);

	const written = JSON.parse(readFileSync(s.settingsPath, "utf8"));
	assert.deepEqual(Object.keys(written), Object.keys(settings), "top-level keys keep their order");
	assert.deepEqual(written.defaultModelSelection, settings.defaultModelSelection);
	assert.equal(written.trailingKey, "kept");
	assert.deepEqual(written.providerInstances.pi, settings.providerInstances.pi);
	assert.deepEqual(written.providerInstances.antigravity, settings.providerInstances.antigravity);
	assert.deepEqual(Object.keys(written.providerInstances), ["pi", "antigravity", "pi-repository", "pi-advisor", "pi-research", "pi-classifier", "pi-implementation-bash"]);
	assert.deepEqual(written.providerInstances["pi-advisor"].config, { launchArgs: `--no-tools ${lean}` });
	assert.equal(written.providerInstances["pi-implementation-bash"].displayName, "Pi · Implementation + Shell");
	assert.match(result.stdout, /pi-advisor/);

	const [backup, ...rest] = s.backups();
	assert.equal(rest.length, 0);
	assert.match(backup, /^settings\.json\.bak-\d{14,}$/);
	assert.equal(readFileSync(join(s.t3Home, "userdata", backup), "utf8"), s.text);
	assert.ok(readFileSync(s.settingsPath, "utf8").endsWith("}\n"));
});

test("an instance named in the profile file replaces the existing one wholesale", (t) => {
	const s = setup(t, {
		settings: {
			providerInstances: {
				pi: { driver: "pi", enabled: true },
				"pi-repository": { driver: "pi", displayName: "Old", enabled: false, config: { launchArgs: "--old", extra: 1 } },
			},
		},
	});
	assert.equal(run().code, 0);
	const written = JSON.parse(readFileSync(s.settingsPath, "utf8"));
	assert.deepEqual(written.providerInstances["pi-repository"], {
		driver: "pi",
		displayName: "Pi · Repository",
		enabled: true,
		config: { launchArgs: `--tools read,grep,find,ls ${lean}` },
	});
});

test("the base instance's config is copied into each instance with only launchArgs replaced", (t) => {
	const base = { binaryPath: "/opt/pi/bin/pi", env: { PI_OFFLINE: "1" }, launchArgs: "--model other" };
	const s = setup(t, { settings: { providerInstances: { pi: { driver: "pi", enabled: true, config: base } } } });
	assert.equal(run().code, 0);
	const written = JSON.parse(readFileSync(s.settingsPath, "utf8"));
	assert.deepEqual(written.providerInstances["pi-advisor"].config, {
		binaryPath: "/opt/pi/bin/pi",
		env: { PI_OFFLINE: "1" },
		launchArgs: `--no-tools ${lean}`,
	});
	assert.deepEqual(written.providerInstances.pi.config, base, "the base instance itself is untouched");
});

test("a second sync finds nothing to change and leaves no second backup", (t) => {
	const s = setup(t);
	assert.equal(run().code, 0);
	const once = readFileSync(s.settingsPath, "utf8");
	const again = run();
	assert.equal(again.code, 0, again.stderr);
	assert.match(again.stdout, /Up to date/);
	assert.equal(readFileSync(s.settingsPath, "utf8"), once);
	assert.equal(s.backups().length, 1);
});

test("a path with a space or a quote is double-quoted in launchArgs, the way T3 splits the string", (t) => {
	const spaced = touch(join(tempDir(t), 'with space "and" quote', "index.ts"));
	const s = setup(t, { extension: spaced });
	const dry = run("--dry-run");
	assert.equal(dry.code, 0, dry.stderr);
	const quoted = `"${spaced.replaceAll('"', '\\"')}"`;
	assert.equal(JSON.parse(dry.stdout)["pi-research"].config.launchArgs, `--tools read,grep,find,ls,web_search,fetch_content,source_check,get_search_content ${lean} -e ${quoted}`);
	assert.equal(readFileSync(s.settingsPath, "utf8"), s.text);
});

test("settings that differ only in formatting are not rewritten, and no backup is made", (t) => {
	const s = setup(t);
	assert.equal(run().code, 0);
	const synced = JSON.parse(readFileSync(s.settingsPath, "utf8"));
	// Same values, different indentation, key order and trailing newline: T3 or a person reformatted the file.
	const reformatted = JSON.stringify({ trailingKey: synced.trailingKey, providerInstances: synced.providerInstances, defaultModelSelection: synced.defaultModelSelection, projectSettingsFolded: true }, null, 4);
	writeFileSync(s.settingsPath, reformatted);
	const before = statSync(s.settingsPath);

	const again = run();

	assert.equal(again.code, 0, again.stderr);
	assert.match(again.stdout, /Up to date/);
	assert.equal(readFileSync(s.settingsPath, "utf8"), reformatted);
	assert.equal(statSync(s.settingsPath).ino, before.ino);
	assert.equal(s.backups().length, 1, "only the first sync made a backup");
});

test("the new settings are renamed over the old file in one step, so T3 never reads half of them, and no temp file is left", (t) => {
	const s = setup(t);
	const before = statSync(s.settingsPath).ino;
	assert.equal(run().code, 0);
	assert.notEqual(statSync(s.settingsPath).ino, before, "a new file took the old one's place");
	assert.deepEqual(readdirSync(join(s.t3Home, "userdata")).filter((name) => name !== "settings.json" && !name.startsWith("settings.json.bak-")), []);
});

test("the settings file keeps its permissions, whatever the umask", (t) => {
	for (const [mode, mask] of [[0o600, 0o022], [0o664, 0o077]] as const) {
		const s = setup(t);
		chmodSync(s.settingsPath, mode);
		const previous = process.umask(mask);
		try {
			assert.equal(run().code, 0);
		} finally {
			process.umask(previous);
		}
		assert.equal(statSync(s.settingsPath).mode & 0o777, mode, `mode ${mode.toString(8)} under umask ${mask.toString(8)}`);
	}
});

test("a settings file that is a symlink stays one: its target is updated, and the link is kept", (t) => {
	const s = setup(t);
	const target = join(tempDir(t, "herdr-subagents-t3-real-"), "settings.json");
	renameSync(s.settingsPath, target);
	symlinkSync(target, s.settingsPath);

	const result = run();

	assert.equal(result.code, 0, result.stderr);
	assert.ok(lstatSync(s.settingsPath).isSymbolicLink(), "still a link");
	assert.equal(readlinkSync(s.settingsPath), target);
	assert.ok(JSON.parse(readFileSync(target, "utf8")).providerInstances["pi-advisor"], "the target was updated");
	assert.equal(readFileSync(join(s.t3Home, "userdata", s.backups()[0]), "utf8"), s.text, "the backup holds what the link led to");
	assert.deepEqual(readdirSync(dirname(target)).filter((name) => name !== "settings.json"), [], "and no temp file is left beside the target");
});

test("a T3 instance and a Herdr child get the same tool and extension flags from the same profiles, and only the Herdr child is kept from skills and prompt templates", (t) => {
	const s = setup(t);
	const dry = run("--dry-run");
	assert.equal(dry.code, 0, dry.stderr);
	const instances = JSON.parse(dry.stdout) as Record<string, { config: { launchArgs: string } }>;
	const file = loadProfileFile();
	const names = file.t3?.instances ?? {};
	assert.ok(Object.keys(names).length > 1);
	for (const [id, profiles] of Object.entries(names)) {
		const { tools, extensions } = resolveProfiles(file, profiles, agentDir());
		const argv = buildPiArgs({ model: "m", thinking: "off", name: "n", sessionDir: "/d", approve: false, tools, extensions, skills: [] });
		const herdr = argv.slice(argv.indexOf("--session-dir") + 2);
		// None of these paths has a space, so launchArgs splits on spaces into the flags a T3 child is started with.
		const t3 = instances[id].config.launchArgs.split(" ");
		assert.deepEqual(t3, capabilityArgs(tools, extensions, { skillsAndTemplates: true }), id);
		assert.deepEqual(herdr.filter((arg) => arg !== "--no-skills" && arg !== "--no-prompt-templates"), t3, id);
		assert.ok(herdr.includes("--no-skills") && herdr.includes("--no-prompt-templates"), "a Herdr child is given skills per task");
		assert.ok(!t3.includes("--no-skills") && !t3.includes("--no-prompt-templates"), id);
	}
	assert.equal(readFileSync(s.settingsPath, "utf8"), s.text);
});

test("T3CODE_HOME defaults to ~/.t3", (t) => {
	const home = tempDir(t);
	const s = setup(t);
	setEnv(t, { T3CODE_HOME: undefined, HOME: home });
	mkdirSync(join(home, ".t3", "userdata"), { recursive: true });
	writeFileSync(join(home, ".t3", "userdata", "settings.json"), JSON.stringify(settings));
	assert.equal(run().code, 0);
	assert.ok(JSON.parse(readFileSync(join(home, ".t3", "userdata", "settings.json"), "utf8")).providerInstances["pi-advisor"]);
	assert.equal(readFileSync(s.settingsPath, "utf8"), s.text, "the other T3 home is not touched");
});

const failures: Array<[string, (t: TestContext) => ReturnType<typeof setup>, RegExp]> = [
	[
		"the settings file is not JSON",
		(t) => {
			const s = setup(t);
			writeFileSync(s.settingsPath, "{not json");
			return s;
		},
		/cannot parse T3 settings/,
	],
	[
		"the settings are not a JSON object",
		(t) => {
			const s = setup(t);
			writeFileSync(s.settingsPath, "[]");
			return s;
		},
		/not a JSON object/,
	],
	["the base instance is not in the settings", (t) => setup(t, { settings: { providerInstances: { other: { driver: "pi" } } } }), /T3 base instance "pi" is not in/],
	["an extension path is missing", (t) => setup(t, { extension: "/missing/pi-web-access/index.ts" }), /extension not found: \/missing\/pi-web-access\/index\.ts/],
];

for (const [label, prepare, message] of failures) {
	test(`sync fails and writes nothing when ${label}`, (t) => {
		const s = prepare(t);
		const before = readFileSync(s.settingsPath, "utf8");
		const result = run();
		assert.equal(result.code, 1);
		assert.match(result.stderr, message);
		assert.equal(readFileSync(s.settingsPath, "utf8"), before);
		assert.deepEqual(s.backups(), []);
	});
}

test("sync fails when the T3 settings file does not exist", (t) => {
	const t3Home = tempDir(t);
	useProfiles(t, { profiles: { a: { tools: [] } }, t3: { base: "pi", instances: { "pi-a": ["a"] } } });
	setEnv(t, { T3CODE_HOME: t3Home });
	const result = run();
	assert.equal(result.code, 1);
	assert.match(result.stderr, /cannot read T3 settings .*settings\.json/);
});

test("sync fails without a t3 section or with an unknown profile", (t) => {
	setup(t);
	useProfiles(t, { profiles: { a: { tools: [] } } });
	assert.match(run().stderr, /has no "t3" section/);
	useProfiles(t, { profiles: { a: { tools: [] } }, t3: { base: "pi", instances: { "pi-x": ["nope"] } } });
	const result = run();
	assert.equal(result.code, 1);
	assert.match(result.stderr, /unknown profile "nope"\. Valid profiles: a/);
});

test("an unknown option is a usage error", (t) => {
	setup(t);
	const result = run("--apply");
	assert.equal(result.code, 2);
	assert.match(result.stderr, /usage: t3-sync\.ts \[--dry-run\]/);
});
