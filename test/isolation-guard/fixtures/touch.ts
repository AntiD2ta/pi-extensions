import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the fs call in FIXTURE_CALL while the module loads, as importing an extension that reads its
// settings does. `dir` is the agent dir the way a package resolves it, and `scratch` is a file
// outside every seeded location.
const dir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
if (!dir.includes("pi-guard-")) throw new Error(`touch.ts runs only under the isolation guard, not against ${dir}`);
const scratch = join(fs.mkdtempSync(join(tmpdir(), "guard-fixture-")), "scratch.json");
fs.writeFileSync(scratch, "{}");
await new Function("fs", "dir", "scratch", `return ${process.env.FIXTURE_CALL}`)(fs, dir, scratch);
