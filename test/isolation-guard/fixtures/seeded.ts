import { sep } from "node:path";

// The fixtures leak on purpose, and some of them write. They run only inside the world guard.ts
// seeds, so run directly they stop before they touch a real HOME, agent dir or project.
export function requireSeededWorld(fixture: string, ...paths: string[]) {
	const outer = process.env.PI_ISOLATION_GUARD ? (JSON.parse(process.env.PI_ISOLATION_GUARD) as { outer: string }).outer : undefined;
	for (const path of paths) {
		if (!outer || !path.startsWith(`${outer}${sep}`)) {
			throw new Error(`${fixture} runs only through the isolation guard (test/isolation-guard/guard.ts), not against ${path}`);
		}
	}
}
