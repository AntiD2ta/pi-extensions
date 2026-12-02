// Spawns the watcher, prints its pid, and then simply ends, the way a parent does when it has nothing left to do.
import { spawnWatcher } from "../watcher.ts";

console.log(spawnWatcher(process.argv[2], "token"));
