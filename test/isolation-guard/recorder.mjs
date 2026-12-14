// Preloaded by guard.ts through NODE_OPTIONS, so it runs before any package preload and before any
// test file loads, in every Node process the suite starts. It wraps the fs functions that take a
// path and appends one JSON line to the guard's log for each call that reaches a guarded root.
// Calls made only by code outside the checkout, such as npm reading ~/.npmrc, are not the suite's.
// It is plain JavaScript so that every Node process the command starts can load it, with or without
// type stripping.
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const raw = process.env.PI_ISOLATION_GUARD;
if (raw) install(JSON.parse(raw));

function install({ log, checkout, roots }) {
	const appendFileSync = fs.appendFileSync;
	const seen = new Set();
	// Functions whose second argument is also a path.
	const twoPaths = /^(rename|copyFile|cp|link|symlink)(Sync)?$/;

	// fs takes a string, any Uint8Array such as a Buffer, and any object shaped like a file URL,
	// whichever realm made it.
	function pathOf(arg) {
		try {
			if (typeof arg === "string") return arg;
			if (ArrayBuffer.isView(arg)) return Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength).toString();
			if (arg && typeof arg === "object" && typeof arg.href === "string" && arg.protocol === "file:") return fileURLToPath(arg);
		} catch {
			// fs rejects it too, and some calls, such as existsSync, answer false instead of throwing. The guard must not change what the suite sees.
		}
		return undefined;
	}

	function framesInCheckout() {
		const limit = Error.stackTraceLimit;
		Error.stackTraceLimit = 50;
		const stack = new Error().stack ?? "";
		Error.stackTraceLimit = limit;
		return stack
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.startsWith("at ") && !line.includes(import.meta.url) && checkout.some((dir) => line.includes(dir)));
	}

	function record(op, name, args) {
		for (const arg of args.slice(0, twoPaths.test(name) ? 2 : 1)) {
			const given = pathOf(arg);
			if (given === undefined) continue;
			const path = resolve(given);
			const root = roots.find(
				(candidate) =>
					(path === candidate.path || path.startsWith(candidate.path + sep)) &&
					(!candidate.suffixes || candidate.suffixes.some((suffix) => path.endsWith(suffix))),
			);
			if (!root) continue;
			const inside = framesInCheckout();
			if (inside.length === 0) continue;
			// The innermost frame, then the suite's own outermost one, which is usually the test.
			const own = inside.filter((line) => !line.includes("/node_modules/"));
			const frames = [...new Set([inside[0], own[own.length - 1]].filter(Boolean))];
			const key = `${op} ${path} ${frames.join(" ")}`;
			if (seen.has(key)) continue;
			seen.add(key);
			appendFileSync(log, `${JSON.stringify({ root: root.name, op, path, frames })}\n`);
		}
	}

	function wrap(op, name, original) {
		const wrapped = function (...args) {
			record(op, name, args);
			return Reflect.apply(original, this, args);
		};
		Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
		// realpath and realpathSync carry a `native` variant, which the copy above would hand out unwrapped.
		if (typeof original.native === "function") wrapped.native = wrap(`${op}.native`, name, original.native);
		return wrapped;
	}

	for (const [target, label] of [[fs, "fs"], [fsPromises, "fs/promises"]]) {
		for (const name of Object.keys(target)) {
			if (typeof target[name] !== "function" || !/^[a-z]/.test(name)) continue;
			target[name] = wrap(`${label}.${name}`, name, target[name]);
		}
	}
	syncBuiltinESMExports();
}
