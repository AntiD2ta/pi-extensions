import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// Config, auth, cache, and onboarding lookups read $HOME and PI_CODING_AGENT_DIR, which outranks it.
// Point HOME at an empty directory for each test file and clear PI_CODING_AGENT_DIR, so a real home
// or agent dir cannot change results. Tests that need their own HOME or agent dir still set and
// restore them.
const home = mkdtempSync(join(tmpdir(), "pi-mcp-adapter-test-home-"));
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
afterAll(() => rmSync(home, { recursive: true, force: true }));
