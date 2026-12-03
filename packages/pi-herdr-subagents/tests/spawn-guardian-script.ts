// Starts a guardian for a child this process owns, prints the guardian's pid, and then simply ends, the way a parent does when it has nothing left to do.
import { spawnGuardian, writeGuard } from "../guardian.ts";

const [file] = process.argv.slice(2);
writeGuard(file, { host: "app", name: "review", hostName: "review-1a2b3c", address: "t-review", owner: { pid: process.pid }, guardian: { id: "guardian-1" } });
console.log(spawnGuardian(file, "guardian-1", { guardMs: 50, giveUpMs: 60_000 }));
