import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { requireSeededWorld } from "./seeded.ts";

requireSeededWorld("reload.ts", process.env.HOME ?? "", tmpdir());

// FIXTURE_HOME=temp points HOME at the test's directory and FIXTURE_TRUST=untrusted passes
// { projectTrusted: false }, as the isolated suites do. Without either, the reload leaks.
test("a resource loader reloads", async () => {
	const root = mkdtempSync(join(tmpdir(), "guard-fixture-"));
	if (process.env.FIXTURE_HOME === "temp") process.env.HOME = root;
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager: SettingsManager.inMemory({}, { projectTrusted: process.env.FIXTURE_TRUST !== "untrusted" }),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
});
