import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireSeededWorld } from "./seeded.ts";

// Runs the fs call in FIXTURE_CALL while the module loads, as importing an extension that reads its
// settings does. `dir` is the agent dir the way a package resolves it, `scratch` is a file outside
// every seeded location, and `checkout` is the root of this repository.
const dir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent");
requireSeededWorld("touch.ts", dir, tmpdir());
const scratch = join(fs.mkdtempSync(join(tmpdir(), "guard-fixture-")), "scratch.json");
fs.writeFileSync(scratch, "{}");
const checkout = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
await new Function("fs", "dir", "scratch", "checkout", `return ${process.env.FIXTURE_CALL}`)(fs, dir, scratch, checkout);
