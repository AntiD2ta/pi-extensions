// Stands in for a Pi that guards a child, as a process of its own: it names a guardian for the child, prints "ready" (or why it
// could not), and lives until it is killed.
// Usage: node --experimental-strip-types guard-script.ts <child as JSON> <guard ms>
import { guardChild } from "../guardian.ts";
import type { ChildRef } from "../host.ts";

const [child, guardMs] = process.argv.slice(2);
const problem = guardChild(JSON.parse(child) as ChildRef, { guardMs: Number(guardMs), giveUpMs: 60_000 });
console.log(problem ? `unguarded: ${problem}` : "ready");
setInterval(() => {}, 1000);
