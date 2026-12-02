import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Profile, T3, and host lookups read the real home and the shell's host variables. Point HOME
// at an empty directory and drop those variables so the machine running the tests cannot change
// results. Tests that need a variable set it themselves and restore it.
const home = mkdtempSync(join(tmpdir(), "herdr-subagents-test-home-"));
process.env.HOME = home;
delete process.env.USERPROFILE;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.T3CODE_HOME;
delete process.env.T3CODE_THREAD_ID;
for (const key of Object.keys(process.env)) {
	if (key.startsWith("HERDR_") || key.startsWith("HC_")) delete process.env[key];
}
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
