import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Stands in for a package's tests/setup.ts. FIXTURE_CLEAR_AGENT_DIR=0 drops its last line.
process.env.HOME = mkdtempSync(join(tmpdir(), "guard-fixture-home-"));
if (process.env.FIXTURE_CLEAR_AGENT_DIR !== "0") delete process.env.PI_CODING_AGENT_DIR;
