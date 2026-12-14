import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// The adapter reads config, caches, onboarding state and OAuth credentials from $HOME and from
// PI_CODING_AGENT_DIR, which outranks it. Legacy OAuth token files live in MCP_OAUTH_DIR when it is
// set, and saving a credential deletes the matching legacy file, so a test that reaches the real
// directory can delete a developer's tokens. Point HOME at an empty directory for each test file and
// clear both variables, so a real home, agent dir or token directory cannot change results or
// disappear. `env` in vitest.config.ts already swaps the OS keyring for the in-memory store. Tests
// that need their own HOME, agent dir or OAuth dir still set and restore them.
const home = mkdtempSync(join(tmpdir(), "pi-mcp-adapter-test-home-"));
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.MCP_OAUTH_DIR;
afterAll(() => rmSync(home, { recursive: true, force: true }));
