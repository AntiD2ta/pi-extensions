// Writes one T3 provider instance per profile combination, from the same profile file the subagent tool reads.
// Usage: node --experimental-strip-types t3-sync.ts [--dry-run]
import { closeSync, constants, copyFileSync, fchmodSync, openSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { agentDir, capabilityArgs, loadProfileFile, resolveProfiles } from "./profiles.ts";
import { errorMessage, expandHome, isRecord } from "./util.ts";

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
			displayName: `Pi · ${names.map((name) => name.charAt(0).toUpperCase() + name.slice(1)).join(" + ")}`,
			enabled: true,
			// T3 holds launchArgs as one string and splits it like a shell, so an argument with a space or quote is double-quoted.
			config: { ...baseConfig, launchArgs: capabilityArgs(tools, extensions, { skillsAndTemplates: true }).map((arg) => (/[\s"'\\]/.test(arg) ? `"${arg.replace(/(["\\])/g, "\\$1")}"` : arg)).join(" ") },
		};
	}

	const next = { ...settings, providerInstances: { ...existing, ...instances } };
	// Formatting is not a change: only the parsed values decide.
	const changed = !isDeepStrictEqual(settings, next);
	if (options.dryRun || !changed) return { settingsPath, instances, changed };
	const backupPath = `${settingsPath}.bak-${new Date().toISOString().replace(/\D/g, "")}`;
	copyFileSync(settingsPath, backupPath, constants.COPYFILE_EXCL);
	// T3 reloads this file on its own, so it is replaced in one rename and never seen half written. A link stays a link:
	// the new file is written beside the target and renamed over it.
	const target = realpathSync(settingsPath);
	const temp = join(dirname(target), `.settings.json.tmp-${process.pid}`);
	// It is created with the original's mode, so it is never more open than that.
	const mode = statSync(target).mode & 0o7777;
	const fd = openSync(temp, "wx", mode);
	try {
		fchmodSync(fd, mode);
		writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, target);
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
