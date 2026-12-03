// Stands in for a Pi that guards a child, as a process of its own: it names a guardian for the App child `review`, prints "ready",
// and lives until it is killed.
// Usage: node --experimental-strip-types guard-script.ts <host name> <guard ms>
import { guardChild } from "../guardian.ts";

const [hostName, guardMs] = process.argv.slice(2);
guardChild({ host: "app", name: "review", hostName, address: "t-review" }, { guardMs: Number(guardMs), giveUpMs: 60_000 });
console.log("ready");
setInterval(() => {}, 1000);
