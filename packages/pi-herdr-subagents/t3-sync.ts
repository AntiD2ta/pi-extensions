// Writes one T3 provider instance per profile combination, from the same profile file the subagent tool reads.
// Usage: node --experimental-strip-types t3-sync.ts [--dry-run]
import { constants, copyFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { agentDir, loadProfileFile, resolveProfiles } from "./profiles.ts";
import { errorMessage, expandHome, isRecord } from "./util.ts";

const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** T3 holds launchArgs as one space-separated string. T3 has no TUI, so only profile tools and extensions go in. */
function launchArgs(tools: readonly string[], extensions: readonly string[]): string {
	const spaced = extensions.find((path) => /\s/.test(path));
	if (spaced) throw new Error(`extension path has whitespace, which T3 launchArgs cannot hold: ${spaced}`);
	return [
		...(tools.length > 0 ? ["--tools", tools.join(",")] : ["--no-tools"]),
		"--no-skills", "--no-prompt-templates", "--no-extensions",
		...extensions.flatMap((path) => ["-e", path]),
	].join(" ");
}

function syncT3(options: { dryRun?: boolean } = {}) {
	const dir = agentDir();
	const profileFile = loadProfileFile(dir);
	if (!profileFile.t3) throw new Error(`${join(dir, "subagent-profiles.json")} has no "t3" section`);
	const { base, instances: wanted } = profileFile.t3;

	const settingsPath = join(expandHome(process.env.T3CODE_HOME || "~/.t3"), "userdata", "settings.json");
	let original: string;
	try {
		original = readFileSync(settingsPath, "utf8");
	} catch (error) {
		throw new Error(`cannot read T3 settings ${settingsPath}: ${errorMessage(error)}`);
	}
	let settings: unknown;
	try {
		settings = JSON.parse(original);
	} catch (error) {
		throw new Error(`cannot parse T3 settings ${settingsPath}: ${errorMessage(error)}`);
	}
	if (!isRecord(settings)) throw new Error(`cannot parse T3 settings ${settingsPath}: not a JSON object`);
	const existing = isRecord(settings.providerInstances) ? settings.providerInstances : {};
	const baseInstance = existing[base];
	if (!isRecord(baseInstance)) throw new Error(`T3 base instance "${base}" is not in ${settingsPath}`);
	const baseConfig = isRecord(baseInstance.config) ? baseInstance.config : {};

	const instances: Record<string, unknown> = {};
	for (const [id, names] of Object.entries(wanted)) {
		const { tools, extensions } = resolveProfiles(profileFile, names, dir);
		instances[id] = {
			driver: "pi",
			displayName: `Pi · ${names.map(title).join(" + ")}`,
			enabled: true,
			config: { ...baseConfig, launchArgs: launchArgs(tools, extensions) },
		};
	}

	const next = `${JSON.stringify({ ...settings, providerInstances: { ...existing, ...instances } }, null, 2)}\n`;
	if (options.dryRun || next === original) return { settingsPath, instances, changed: next !== original };
	const backupPath = `${settingsPath}.bak-${new Date().toISOString().replace(/\D/g, "")}`;
	copyFileSync(settingsPath, backupPath, constants.COPYFILE_EXCL);
	writeFileSync(settingsPath, next);
	return { settingsPath, instances, changed: true, backupPath };
}

function main(args: string[]): number {
	if (args.some((arg) => arg !== "--dry-run")) {
		console.error("usage: t3-sync.ts [--dry-run]");
		return 2;
	}
	const dryRun = args.length > 0;
	try {
		const result = syncT3({ dryRun });
		if (dryRun) {
			console.log(JSON.stringify(result.instances, null, 2));
			console.error(`dry run: nothing written to ${result.settingsPath}`);
		} else if (result.changed) {
			console.log(`Wrote ${Object.keys(result.instances).join(", ")} to ${result.settingsPath}\nBackup: ${result.backupPath}`);
		} else {
			console.log(`Up to date: ${result.settingsPath}`);
		}
		return 0;
	} catch (error) {
		console.error(`t3-sync: ${errorMessage(error)}`);
		return 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	process.exitCode = main(process.argv.slice(2));
}
