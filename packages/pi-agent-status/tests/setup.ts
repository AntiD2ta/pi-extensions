import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Pi's resource loader reads $HOME/.agents/skills, and a session's credential checks can finish
// after the test that started them, so a per-test HOME does not cover every read. Point HOME at an
// empty directory and clear PI_CODING_AGENT_DIR, which outranks it, so a real home or agent dir
// cannot change results.
const home = mkdtempSync(join(tmpdir(), "pi-agent-status-test-home-"));
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
