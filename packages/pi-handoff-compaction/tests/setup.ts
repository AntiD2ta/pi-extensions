import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Importing the Powerline extension reads the agent dir at load time, before a test body can set HOME.
// Point HOME at an empty directory and clear PI_CODING_AGENT_DIR, which outranks it, so a real agent
// dir cannot change results. Tests that need their own HOME or agent dir still set and restore them.
const home = mkdtempSync(join(tmpdir(), "pi-handoff-test-home-"));
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
