// Stands in for a Pi that guards a child, as a process of its own: it names a guardian for the child, prints "ready" (or why it
// could not), and lives until it is killed. With a gate file it prints "waiting" first and goes on once the file exists.
// Usage: node --experimental-strip-types guard-script.ts <child as JSON> <guard ms> [gate file]
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import { guardChild } from "../guardian.ts";
import type { ChildRef } from "../host.ts";

const [child, guardMs, gate] = process.argv.slice(2);
if (gate) {
	console.log("waiting");
	while (!existsSync(gate)) await sleep(10);
}
const problem = guardChild(JSON.parse(child) as ChildRef, { guardMs: Number(guardMs), giveUpMs: 60_000 });
console.log(problem ? `unguarded: ${problem}` : "ready");
setInterval(() => {}, 1000);
