import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Runs a suite command in a seeded outer world and fails when the suite reaches into it.
//
//   node --experimental-strip-types test/isolation-guard/guard.ts <command> [args...]
//
// The outer world stands in for the developer's machine: a HOME with a ~/.pi/agent and a
// ~/.agents/skills, a PI_CODING_AGENT_DIR, an MCP_OAUTH_DIR, and an .agents/skills and an AGENTS.md
// above the temp dir that tests build their directories in. It also watches the project MCP config
// files in the checkout. recorder.mjs is preloaded into every Node process the command starts,
// ahead of any package preload and test file, and logs each fs call that touches those locations.
// A suite that isolates itself never touches them.
//
// It sees only Node processes that inherit NODE_OPTIONS, and it ignores calls made by code outside
// the checkout, such as npm reading ~/.npmrc. It does not run on Windows.

const [command, ...args] = process.argv.slice(2);
if (!command) {
	console.error("usage: node --experimental-strip-types test/isolation-guard/guard.ts <command> [args...]");
	process.exit(2);
}

interface Hit {
	root: string;
	op: string;
	path: string;
	frames: string[];
}

const here = dirname(fileURLToPath(import.meta.url));
const checkout = realpathSync(join(here, "..", ".."));
const outer = realpathSync(mkdtempSync(join(tmpdir(), "pi-guard-")));
const home = join(outer, "home");
const agentDir = join(outer, "agent");
const ancestor = join(outer, ".agents");
const oauthDir = join(outer, "mcp-oauth");
const temp = join(outer, "tmp");
const log = join(outer, "hits.log");

function seed(directory: string, files: Record<string, string> = {}) {
	mkdirSync(directory, { recursive: true });
	for (const [name, content] of Object.entries(files)) {
		mkdirSync(dirname(join(directory, name)), { recursive: true });
		writeFileSync(join(directory, name), content);
	}
}

const skill = (name: string) => `---\nname: ${name}\ndescription: Seeded by the isolation guard.\n---\n`;
seed(join(home, ".pi", "agent"), { "settings.json": "{}\n" });
seed(join(home, ".agents", "skills"), { "outer-home/SKILL.md": skill("outer-home") });
seed(agentDir, { "settings.json": "{}\n" });
seed(join(ancestor, "skills"), { "outer-ancestor/SKILL.md": skill("outer-ancestor") });
seed(outer, { "AGENTS.md": "Seeded by the isolation guard.\n" });
seed(temp);
writeFileSync(log, "");

// A root is a path, or a path with suffixes: only paths below it that end in one of them count.
interface Root {
	name: string;
	path: string;
	suffixes?: string[];
	where?: string;
}
const roots: Root[] = [
	{ name: "outer HOME", path: home },
	{ name: "PI_CODING_AGENT_DIR", path: agentDir },
	{ name: "ancestor .agents/skills", path: ancestor },
	{ name: "ancestor AGENTS.md", path: join(outer, "AGENTS.md") },
	{ name: "MCP_OAUTH_DIR", path: oauthDir },
	// The adapter merges <cwd>/.mcp.json and <cwd>/.pi/mcp.json and starts the eager servers they declare.
	{ name: "checkout project MCP config", path: checkout, suffixes: ["/.mcp.json", "/.pi/mcp.json"], where: ".mcp.json and .pi/mcp.json anywhere in the checkout" },
];
const checkouts = [checkout, pathToFileURL(checkout).href];
let status = 1;
try {
	const result = spawnSync(command, args, {
		stdio: "inherit",
		env: {
			...process.env,
			HOME: home,
			PI_CODING_AGENT_DIR: agentDir,
			MCP_OAUTH_DIR: oauthDir,
			TMPDIR: temp,
			NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(join(here, "recorder.mjs")).href}`].filter(Boolean).join(" "),
			PI_ISOLATION_GUARD: JSON.stringify({ log, checkout: checkouts, roots, outer }),
		},
	});
	if (result.error) console.error(`isolation guard: cannot run ${command}: ${result.error.message}`);
	status = result.status ?? 1;
	const hits = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Hit);
	if (hits.length === 0) {
		const names = roots.map((root) => root.name);
		console.error(`isolation guard: the suite stayed out of the ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
	} else {
		report(hits);
		if (status === 0) status = 1;
	}
} finally {
	rmSync(outer, { recursive: true, force: true });
}
process.exit(status);

function report(hits: Hit[]) {
	const shorten = (text: string) => text.replace(/^at /, "").replaceAll(outer, "<outer>").replaceAll("file://", "").replaceAll(`${checkout}/`, "");
	const lines = [`isolation guard: the suite reached the developer's machine (distinct accesses: ${hits.length})`];
	for (const root of roots) {
		const rootHits = hits.filter((hit) => hit.root === root.name);
		if (rootHits.length === 0) continue;
		lines.push(`${root.name} (${root.where ?? shorten(root.path)}): ${rootHits.length}`);
		// Group by the file of the suite's own code that made the call, so each leak shows once with an example.
		const callers = new Map<string, Hit[]>();
		for (const hit of rootHits) {
			const caller = shorten(hit.frames[hit.frames.length - 1]).replace(/:\d+:\d+\)?$/, "").replace(/^.*\(/, "");
			callers.set(caller, [...(callers.get(caller) ?? []), hit]);
		}
		for (const [caller, callerHits] of [...callers].sort((a, b) => b[1].length - a[1].length)) {
			const [example] = callerHits;
			lines.push(`  ${caller}: ${callerHits.length}`, `    e.g. ${example.op} ${shorten(example.path)}`);
			if (example.frames.length > 1) lines.push(`    via ${shorten(example.frames[0])}`);
		}
	}
	lines.push("Point HOME at a temp directory, clear or replace PI_CODING_AGENT_DIR, pass { projectTrusted: false } to the settings manager and { noContextFiles: true } to the loader, before anything builds a resource loader or imports an extension that reads them.");
	console.error(lines.join("\n"));
}
