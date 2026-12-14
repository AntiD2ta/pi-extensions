import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireSeededWorld } from "./seeded.ts";

// Runs the fs call in FIXTURE_CALL while the module loads, as importing an extension that reads its
// settings does. `dir` is the agent dir the way a package resolves it, and `scratch` is a file
// outside every seeded location.
const dir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
requireSeededWorld("touch.ts", dir, tmpdir());
const scratch = join(fs.mkdtempSync(join(tmpdir(), "guard-fixture-")), "scratch.json");
fs.writeFileSync(scratch, "{}");
await new Function("fs", "dir", "scratch", `return ${process.env.FIXTURE_CALL}`)(fs, dir, scratch);
