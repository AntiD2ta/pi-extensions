// Runs the extension the way a Pi parent would, in its own process, so a test can kill it. Before it says "ready" it prints the
// entries its session holds, as one line of JSON, so that a test can resume that session in another Pi.
// Usage: node --experimental-strip-types parent-harness.ts <child name> [clean | reload | switch | read | creating | stuck | signal]
//        node --experimental-strip-types parent-harness.ts - resume <entries file> <session id>
//   clean:    quit after starting the child
//   reload:   reload the extension on the same session after starting the child
//   switch:   move to another session after starting the child
//   read:     read the result of the child after starting it, which has written nothing yet and so is still pending
//   creating: report ready while the child is still being started, which the host may hold up
//   stuck:    stop the child after starting it, which a host that refuses the removal does not let through
//   signal:   end the session and exit on SIGTERM, as Pi does
//   resume:   resume the session that holds the entries in the file, and say what it lists, how many entries it wrote and how many messages it sent
import { readFileSync } from "node:fs";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import extension from "../index.ts";

type Execute = (id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: { cwd: string }) => Promise<unknown>;
type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;
type Entries = Array<Record<string, unknown>>;

function load(entries: Entries, id: string) {
	let execute: Execute | undefined;
	let sent = 0;
	const handlers = new Map<string, Handler>();
	const pi = {
		registerTool(tool: { execute: Execute }) {
			execute = tool.execute;
		},
		registerMessageRenderer() {},
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		sendMessage() {
			sent += 1;
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ type: "custom", customType, data });
		},
	};
	// A short guardian poll keeps the tests that kill this process quick.
	extension(pi as unknown as ExtensionAPI, { guardMs: 100 });
	const ctx = { cwd: process.cwd(), sessionManager: { getEntries: () => entries, getSessionId: () => id, getSessionFile: () => `/sessions/${id}.jsonl` }, ui: { notify() {} } };
	return {
		start: (reason: string) => handlers.get("session_start")?.({ type: "session_start", reason }, ctx),
		shutdown: (reason: string) => handlers.get("session_shutdown")?.({ type: "session_shutdown", reason }, ctx),
		startChild: (name: string) =>
			execute?.("1", { action: "start", name, task: "work", model: "provider/model", thinking: "low", profiles: [] }, undefined, undefined, ctx),
		stopChild: (name: string) => execute?.("2", { action: "stop", name }, undefined, undefined, ctx),
		readResult: (name: string) => execute?.("3", { action: "result", name }, undefined, undefined, ctx),
		list: () => execute?.("4", { action: "list" }, undefined, undefined, ctx) as Promise<{ content: Array<{ text: string }> }>,
		sent: () => sent,
	};
}

const [name, mode, entriesFile, sessionId] = process.argv.slice(2);
if (mode === "resume") {
	const held: Entries = JSON.parse(readFileSync(entriesFile, "utf8"));
	const before = held.length;
	const resumed = load(held, sessionId);
	await resumed.start("resume");
	console.log(JSON.stringify({ rows: (await resumed.list()).content[0].text, recorded: held.length - before, sent: resumed.sent() }));
	console.log("ready");
	setInterval(() => {}, 1000);
	await new Promise(() => {});
}
const entries: Entries = [];
const first = load(entries, "session-a");
await first.start("startup");
if (mode === "creating") void first.startChild(name);
else await first.startChild(name);
if (mode === "stuck") await first.stopChild(name);
if (mode === "read") await first.readResult(name);
if (mode === "clean") {
	await first.shutdown("quit");
	console.log("ready");
	process.exit(0);
}
if (mode === "reload") {
	await first.shutdown("reload");
	await load(entries, "session-a").start("reload");
}
if (mode === "switch") {
	await first.shutdown("new");
	await load([], "session-b").start("new");
}
if (mode === "signal") {
	process.on("SIGTERM", async () => {
		await first.shutdown("quit");
		process.exit(0);
	});
}
console.log(JSON.stringify(entries));
console.log("ready");
setInterval(() => {}, 1000);
