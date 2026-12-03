import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { errorMessage, expandHome, isRecord, isStringArray, unique } from "./util.ts";

export interface Profile {
	tools: string[];
	extensions?: string[];
}

export interface ProfileFile {
	childExtensions?: string[];
	profiles: Record<string, Profile>;
	t3?: { base: string; instances: Record<string, string[]> };
}

interface PiLaunch {
	model: string;
	thinking: string;
	name: string;
	sessionDir: string;
	/** Trust the folder's own Pi files for this run. */
	approve: boolean;
	tools: readonly string[];
	extensions: readonly string[];
	skills: readonly string[];
}

export function agentDir(): string {
	const dir = process.env.PI_CODING_AGENT_DIR;
	return dir ? expandHome(dir) : join(homedir(), ".pi", "agent");
}

/** Read the profile file. Callers read it on every use, so edits apply to the next start. */
export function loadProfileFile(dir: string = agentDir()): ProfileFile {
	const path = join(dir, "subagent-profiles.json");
	let data: unknown;
	try {
		data = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`cannot read profile file ${path}: ${errorMessage(error)}`);
	}
	const fail = (what: string) => new Error(`${path}: ${what}`);
	if (!isRecord(data) || !isRecord(data.profiles)) throw fail('"profiles" must be an object');
	const profiles: Record<string, Profile> = {};
	for (const [name, profile] of Object.entries(data.profiles)) {
		if (!isRecord(profile) || !isStringArray(profile.tools)) throw fail(`profile "${name}" needs a "tools" array of strings`);
		if (profile.extensions !== undefined && !isStringArray(profile.extensions)) {
			throw fail(`profile "${name}": "extensions" must be an array of strings`);
		}
		profiles[name] = { tools: profile.tools, extensions: profile.extensions };
	}
	if (data.childExtensions !== undefined && !isStringArray(data.childExtensions)) {
		throw fail('"childExtensions" must be an array of strings');
	}
	let t3: ProfileFile["t3"];
	if (data.t3 !== undefined) {
		const { base, instances } = isRecord(data.t3) ? data.t3 : { base: undefined, instances: undefined };
		if (typeof base !== "string" || !isRecord(instances)) throw fail('"t3" needs a "base" string and an "instances" object');
		t3 = { base, instances: {} };
		for (const [id, names] of Object.entries(instances)) {
			if (!isStringArray(names)) throw fail(`t3 instance "${id}" must be an array of profile names`);
			t3.instances[id] = names;
		}
	}
	return { childExtensions: data.childExtensions, profiles, t3 };
}

/**
 * Expand `~/`, resolve relative paths against `base`, and require that each path exists.
 * `builtin:` entries pass through unchecked. Every missing path is named.
 */
export function resolvePaths(entries: readonly string[], base: string, kind: string): string[] {
	const missing: string[] = [];
	const paths = entries.map((entry) => {
		if (entry.startsWith("builtin:")) return entry;
		const path = resolve(base, expandHome(entry));
		if (!existsSync(path)) missing.push(path);
		return path;
	});
	if (missing.length > 0) throw new Error(`${kind} not found: ${missing.join(", ")}`);
	return paths;
}

/** Profiles are additive: tools and extensions are the de-duplicated unions, in order. */
export function resolveProfiles(file: ProfileFile, names: readonly string[], base: string): { tools: string[]; extensions: string[] } {
	const unknown = names.filter((name) => !Object.hasOwn(file.profiles, name));
	if (unknown.length > 0) {
		throw new Error(`unknown profile ${unknown.map((name) => `"${name}"`).join(", ")}. Valid profiles: ${Object.keys(file.profiles).join(", ")}`);
	}
	const selected = names.map((name) => file.profiles[name]);
	return {
		tools: unique(selected.flatMap((profile) => profile.tools)),
		extensions: unique(resolvePaths(selected.flatMap((profile) => profile.extensions ?? []), base, "extension")),
	};
}

/**
 * The flags that fix what a child can use. Herdr children and T3 provider instances both start from these. A Herdr child
 * also gets no skills or prompt templates of its own, because skills are passed per task. A T3 child finds them like any
 * session, with `skillsAndTemplates`.
 */
export function capabilityArgs(tools: readonly string[], extensions: readonly string[], { skillsAndTemplates = false } = {}): string[] {
	return [
		...(tools.length > 0 ? ["--tools", tools.join(",")] : ["--no-tools"]),
		...(skillsAndTemplates ? [] : ["--no-skills", "--no-prompt-templates"]),
		"--no-extensions",
		...extensions.flatMap((path) => ["-e", path]),
	];
}

export function buildPiArgs(launch: PiLaunch): string[] {
	return [
		"--model", launch.model,
		"--thinking", launch.thinking,
		launch.approve ? "--approve" : "--no-approve",
		"--name", launch.name,
		"--session-dir", launch.sessionDir,
		...capabilityArgs(launch.tools, launch.extensions),
		...launch.skills.flatMap((path) => ["--skill", path]),
	];
}

/**
 * Whether Pi has a saved yes for the folder, read as Pi does: the folder is resolved to its real path, and the closest
 * of it and its parents decides. A null entry is skipped. No entry, a no, or a store that is missing, unreadable or
 * malformed (not an object of yes, no and null) is no trust. The real path comes back with the answer, because it is the
 * folder the answer is for, and the one a child must start in. A folder that is not there stays as given, and is no trust.
 */
export function trustedFolder(folder: string, dir: string = agentDir()): { path: string; trusted: boolean } {
	let path: string;
	try {
		path = realpathSync(folder);
	} catch {
		return { path: folder, trusted: false };
	}
	let store: unknown;
	try {
		store = JSON.parse(readFileSync(join(dir, "trust.json"), "utf8"));
	} catch {
		return { path, trusted: false };
	}
	if (!isRecord(store) || !Object.values(store).every((saved) => saved === true || saved === false || saved === null)) return { path, trusted: false };
	for (let at = path; ; at = dirname(at)) {
		const saved = store[at];
		if (typeof saved === "boolean") return { path, trusted: saved };
		if (dirname(at) === at) return { path, trusted: false };
	}
}
