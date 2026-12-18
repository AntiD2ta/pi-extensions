import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const rootManifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8"));
const toolDisplayManifest = JSON.parse(
	readFileSync(join(repositoryRoot, "packages", "pi-tool-display", "package.json"), "utf8"),
);
const handoffManifest = JSON.parse(
	readFileSync(join(repositoryRoot, "packages", "pi-handoff-compaction", "package.json"), "utf8"),
);
const powerlineManifest = JSON.parse(
	readFileSync(join(repositoryRoot, "packages", "pi-powerline-footer", "package.json"), "utf8"),
);

// The loader and the extensions it loads read $HOME and PI_CODING_AGENT_DIR, so the file runs with
// HOME in an empty directory and no agent dir. pi-mcp-adapter reads .mcp.json and .pi/mcp.json from
// the cwd when it loads, and starts the eager servers they declare, so the file runs from that
// directory too.
const home = mkdtempSync(join(tmpdir(), "pi-extensions-home-"));
const originalEnv = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
const originalCwd = process.cwd();
before(() => {
	process.env.HOME = home;
	delete process.env.PI_CODING_AGENT_DIR;
	process.chdir(home);
});
after(() => {
	process.chdir(originalCwd);
	for (const [name, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

function createPackageFixture() {
	const tempDir = mkdtempSync(join(tmpdir(), "pi-extensions-test-"));
	const packageDir = join(tempDir, "package");
	const agentDir = join(tempDir, "agent");
	mkdirSync(join(packageDir, "packages", "alpha"), { recursive: true });
	mkdirSync(join(packageDir, "packages", "beta"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(packageDir, "packages", "alpha", "index.ts"), "export default function() {}\n");
	writeFileSync(join(packageDir, "packages", "beta", "index.ts"), "export default function() {}\n");
	writeFileSync(
		join(packageDir, "package.json"),
		JSON.stringify({ name: "fixture", ...(rootManifest.pi === undefined ? {} : { pi: rootManifest.pi }) }),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [packageDir] }));

	return { agentDir, packageDir, tempDir };
}

// An untrusted project keeps the loader out of the .agents/skills directories above the temp dir.
// Context files are read from every ancestor directory whatever the trust, so discovery is off.
function createResourceLoader(packageDir: string, agentDir: string) {
	return new DefaultResourceLoader({
		cwd: packageDir,
		agentDir,
		settingsManager: SettingsManager.create(packageDir, agentDir, { projectTrusted: false }),
		noContextFiles: true,
	});
}

async function loadExtensionPaths(packageDir: string, agentDir: string) {
	const resourceLoader = createResourceLoader(packageDir, agentDir);
	await resourceLoader.reload();
	return resourceLoader.getExtensions().extensions.map((extension) => extension.path).sort();
}

test("root manifest declares one entry per package and its themes", () => {
	assert.deepEqual(rootManifest.pi, {
		extensions: ["packages/*/index.ts"],
		themes: ["packages/*/themes/*.json"],
	});
});

test("handoff compaction is a workspace package", () => {
	assert.ok(rootManifest.workspaces.includes("packages/pi-handoff-compaction"));
});

test("handoff compaction supports Pi 0.87 through 1.9", () => {
	assert.deepEqual(handoffManifest.peerDependencies, {
		"@earendil-works/pi-ai": ">=0.87.0 <1.10.0",
		"@earendil-works/pi-coding-agent": ">=0.87.0 <1.10.0",
		"@earendil-works/pi-tui": ">=0.87.0 <1.10.0",
	});
});

test("pi-powerline-footer supports Pi 0.81 through 1.9", () => {
	assert.deepEqual(powerlineManifest.peerDependencies, {
		"@earendil-works/pi-ai": ">=0.81.0 <1.10.0",
		"@earendil-works/pi-coding-agent": ">=0.81.0 <1.10.0",
		"@earendil-works/pi-tui": ">=0.81.0 <1.10.0",
	});
});

test("pi-tool-display supports Pi 0.85 through 1.9", () => {
	assert.deepEqual(toolDisplayManifest.peerDependencies, {
		"@earendil-works/pi-coding-agent": ">=0.85.0 <1.10.0",
		"@earendil-works/pi-tui": ">=0.85.0 <1.10.0",
	});
});

test("pi-tool-display publishes its provenance records", () => {
	assert.ok(toolDisplayManifest.files.includes("UPSTREAM.md"));
	assert.ok(toolDisplayManifest.files.includes("NOTICE"));
});

test("visual-profile package contributes one entry and its themes", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));
	writeFileSync(join(fixture.agentDir, "settings.json"), JSON.stringify({ packages: [repositoryRoot] }));

	const resourceLoader = createResourceLoader(fixture.packageDir, fixture.agentDir);
	await resourceLoader.reload();

	assert.deepEqual(
		resourceLoader.getExtensions().extensions
			.map((extension) => extension.path)
			.filter((path) => path.includes("pi-visual-profile"))
			.sort(),
		[join(repositoryRoot, "packages", "pi-visual-profile", "index.ts")],
	);
	const visualProfileThemes = resourceLoader.getThemes().themes
		.map((theme) => theme.name)
		.filter((name): name is string => name?.startsWith("pi-visual-profile") === true)
		.sort();
	assert.deepEqual(visualProfileThemes, ["pi-visual-profile-dark", "pi-visual-profile-light"]);
});

test("root manifest discovers pi-tool-display exactly once", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));
	writeFileSync(join(fixture.agentDir, "settings.json"), JSON.stringify({ packages: [repositoryRoot] }));

	const resourceLoader = createResourceLoader(fixture.packageDir, fixture.agentDir);
	await resourceLoader.reload();

	assert.deepEqual(
		Array.from(resourceLoader.getExtensions().extensions, (extension) => extension.path)
			.filter((path) => path === join(repositoryRoot, "packages", "pi-tool-display", "index.ts")),
		[join(repositoryRoot, "packages", "pi-tool-display", "index.ts")],
	);
});

test("root manifest loads every workspace extension by default", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));

	const enabledPaths = await loadExtensionPaths(fixture.packageDir, fixture.agentDir);

	assert.deepEqual(enabledPaths, [
		join(fixture.packageDir, "packages", "alpha", "index.ts"),
		join(fixture.packageDir, "packages", "beta", "index.ts"),
	]);
});

test("package filters load only selected workspace extensions", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));
	writeFileSync(
		join(fixture.agentDir, "settings.json"),
		JSON.stringify({
			packages: [
				{
					source: fixture.packageDir,
					extensions: ["packages/alpha/index.ts"],
				},
			],
		}),
	);

	const enabledPaths = await loadExtensionPaths(fixture.packageDir, fixture.agentDir);

	assert.deepEqual(enabledPaths, [join(fixture.packageDir, "packages", "alpha", "index.ts")]);
});

test("package filters load powerline and visual profile independently", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));

	for (const extensionPaths of [
		["packages/pi-powerline-footer/index.ts"],
		["packages/pi-visual-profile/index.ts"],
		["packages/pi-powerline-footer/index.ts", "packages/pi-visual-profile/index.ts"],
	]) {
		writeFileSync(
			join(fixture.agentDir, "settings.json"),
			JSON.stringify({ packages: [{ source: repositoryRoot, extensions: extensionPaths }] }),
		);

		assert.deepEqual(
			await loadExtensionPaths(fixture.packageDir, fixture.agentDir),
			extensionPaths.map((extensionPath) => join(repositoryRoot, extensionPath)).sort(),
		);
	}
});

test("empty package filters load no workspace extensions", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));
	writeFileSync(
		join(fixture.agentDir, "settings.json"),
		JSON.stringify({
			packages: [{ source: fixture.packageDir, extensions: [] }],
		}),
	);

	const enabledPaths = await loadExtensionPaths(fixture.packageDir, fixture.agentDir);

	assert.deepEqual(enabledPaths, []);
});

test("handoff compaction and Powerline package filters are independent", async (t) => {
	const fixture = createPackageFixture();
	t.after(() => rmSync(fixture.tempDir, { recursive: true, force: true }));
	const handoff = join(repositoryRoot, "packages", "pi-handoff-compaction", "index.ts");
	const powerline = join(repositoryRoot, "packages", "pi-powerline-footer", "index.ts");

	for (const [name, extensions, expected] of [
		["handoff only", ["packages/pi-handoff-compaction/index.ts"], [handoff]],
		["Powerline only", ["packages/pi-powerline-footer/index.ts"], [powerline]],
		["both", ["packages/pi-handoff-compaction/index.ts", "packages/pi-powerline-footer/index.ts"], [handoff, powerline]],
		["neither", [], []],
	] as const) {
		writeFileSync(
			join(fixture.agentDir, "settings.json"),
			JSON.stringify({ packages: [{ source: repositoryRoot, extensions }] }),
		);

		assert.deepEqual(
			await loadExtensionPaths(fixture.packageDir, fixture.agentDir),
			expected,
			name,
		);
	}
});
