import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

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

async function loadExtensionPaths(packageDir: string, agentDir: string) {
	const resourceLoader = new DefaultResourceLoader({ cwd: packageDir, agentDir });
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

	const resourceLoader = new DefaultResourceLoader({ cwd: fixture.packageDir, agentDir: fixture.agentDir });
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

	const resourceLoader = new DefaultResourceLoader({ cwd: fixture.packageDir, agentDir: fixture.agentDir });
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
