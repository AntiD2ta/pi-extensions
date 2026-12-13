// A `subagent-result` message in Pi's transcript, drawn like a compact tool row: a header, then a line for each child or, once the card is expanded, the report. A left click expands or collapses one card, as it does a tool row, and ctrl+o does every card.
import { getMarkdownTheme, type MessageRenderer, type MessageRenderOptions, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { type Metrics, readMetrics } from "./metrics.ts";
import { label, pieces } from "./report.ts";
import { isRecord } from "./util.ts";

/** A line of the card: what the status word says, and what follows it. */
interface Row {
	word: string;
	text: string;
	/** What the report holds of the child besides its name, shown after the text in a muted color. */
	notes: string[];
}

/** The color of a status word. A word the extension does not make is secondary text. */
const COLORS = new Map<string, "success" | "error" | "warning">([["complete", "success"], ["failed", "error"], ["blocked", "warning"], ["error", "warning"], ["stranded", "error"]]);

function duration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 1) return "<1s";
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A message from before the metrics were kept has none, and says nothing of them. A part that is not known is left out, so a session with no cost in its file shows none, not `$0.000`. The cost is formatted as Pi's footer formats it. */
function notesOf(metrics: Metrics | undefined): string[] {
	if (!metrics) return [];
	return [
		...(metrics.durationMs === undefined ? [] : [`round elapsed ${duration(metrics.durationMs)}`]),
		...(metrics.cost === undefined ? [] : [`$${metrics.cost.toFixed(3)}`]),
		...(metrics.model ? [metrics.model] : []),
	];
}

/** The line for one child of the message, or undefined when its entry is not one. A notice stands before the verdict, because an error notice can come with a failed one that is not final. */
function rowOf(result: unknown): Row | undefined {
	if (!isRecord(result) || !isRecord(result.child) || !isRecord(result.verdict)) return undefined;
	const { name, sessionDir, round, updates } = result.child;
	const { status } = result.verdict;
	if (typeof name !== "string" || typeof sessionDir !== "string" || typeof round !== "number" || typeof status !== "string") return undefined;
	return {
		word: result.notice === "blocked" || result.notice === "error" ? result.notice : status,
		text: label({ name, sessionDir, round, ...(typeof updates === "number" ? { updates } : {}) }),
		notes: notesOf(readMetrics(result.metrics)),
	};
}

/** The line for one stranded incident, which its key names by the host name of the child, up to the colon. */
const strandedRow = (key: unknown): Row | undefined =>
	typeof key === "string" ? { word: "stranded", text: `${key.split(":")[0]} needs manual removal`, notes: [] } : undefined;

/** The lines of a message's details, or undefined when they are not the ones this extension makes, or hold none. */
function rowsOf(details: unknown): Row[] | undefined {
	if (!isRecord(details)) return undefined;
	const { results = [], stranded = [] } = details;
	if (!Array.isArray(results) || !Array.isArray(stranded)) return undefined;
	const rows = [...results.map(rowOf), ...stranded.map(strandedRow)];
	return rows.length > 0 && rows.every((row) => row !== undefined) ? rows : undefined;
}

/** How far a row's wrapped lines are indented, so that each stays under the child it belongs to. */
const INDENT = 2;
/** How far the text under the header starts after the padding: two columns, then the elbow and a space, as in the result of a tool row. */
const LEAD = 4;

/** The rows, one under the other. A row that does not fit the width goes on in the lines after it, indented, and no line is wider than the width. */
function stacked(rows: readonly string[], width: number): string[] {
	const indent = " ".repeat(Math.min(INDENT, width - 1));
	return rows.flatMap((row) => wrapTextWithAnsi(row, width - indent.length).map((line, index) => (index === 0 ? line : `${indent}${line}`)));
}

/** What the report says, line by line as written, wrapped to the width and not read as Markdown. */
const plain = (text: string, paint: (line: string) => string): Component => ({
	render: (width) => text.split("\n").flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(paint(line), width))),
	invalidate: () => {},
});

/** Whether a card shows its report, and what ctrl+o said when that was set. */
interface View {
	expanded: boolean;
	open: boolean;
}

/**
 * What each card shows, by message. Pi draws a card again when it expands tool output and when the padding or the theme changes,
 * and a click has to outlive that, as it does for a tool row, which keeps its own state. A card starts as ctrl+o has it, a click
 * flips it, and the next time ctrl+o changes, every card follows it again, as every tool row does.
 */
const views = new WeakMap<object, View>();

function viewOf(message: object, expanded: boolean): View {
	const known = views.get(message);
	if (known?.expanded === expanded) return known;
	const view = { expanded, open: expanded };
	views.set(message, view);
	return view;
}

/** What Pi hands a renderer. `keyHint` came with Pi 1.5, so it may be missing. */
type CardOptions = Pick<MessageRenderOptions, "expanded" | "outputPad"> & Partial<Pick<MessageRenderOptions, "keyHint">>;

/** What the card reads of a message: the report the model reads, and the details this extension kept. */
type Message = Pick<Parameters<MessageRenderer>[0], "content" | "details">;

/**
 * The card for a report: the header of a tool row, `• subagent result`, and under its elbow a line for each child and the hint
 * to expand or, expanded, the report: what it says as it is written, and each child's reply as Markdown. A left click on the
 * card expands or collapses it. It has no background. For details that are not this extension's it draws nothing, and Pi shows
 * the message as it shows any other.
 */
export function resultCard(message: Message, options: CardOptions, theme: Pick<Theme, "fg" | "bold">): Component | undefined {
	const rows = rowsOf(message.details);
	if (!rows) return undefined;
	// The key Pi 1.0 to 1.4 binds to expanding tool output, unless the person changed it: those versions pass no way to say.
	const hint = options.keyHint ? options.keyHint("app.tools.expand", "to expand") : `${theme.fg("dim", "ctrl+o")}${theme.fg("muted", " to expand")}`;
	// The bullet shows the worst status of the rows, as a failed tool call turns its bullet red.
	const bullet = (["error", "warning"] as const).find((color) => rows.some(({ word }) => COLORS.get(word) === color)) ?? "success";
	const header = `${theme.fg(bullet, "•")} ${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("muted", "result")}`;
	const lines = [
		...rows.map(({ word, text, notes }) => `${theme.fg(COLORS.get(word) ?? "muted", word)}${theme.fg("toolOutput", `: ${text}`)}${notes.length > 0 ? theme.fg("muted", ` · ${notes.join(" · ")}`) : ""}`),
		`${theme.fg("muted", "(")}${hint}${theme.fg("muted", ")")}`,
	];
	// The report is drawn with the text color and the Markdown theme that Pi draws a custom message with, from the text of the content as Pi takes it.
	const { content } = message;
	const source = typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
	const paint = (line: string) => theme.fg("customMessageText", line);
	// A reply is a Markdown of its own, so that what it holds, such as a code block it never closes, cannot reach what comes after it.
	let parts: Component[] | undefined;
	const expandedParts = () =>
		(parts ??= pieces(source).map(({ text, reply }) => (reply ? new Markdown(text.replace(/^(?:[ \t]*\n)+/, "").trimEnd(), 0, 0, getMarkdownTheme(), { color: paint }) : plain(text, paint))));
	const view = viewOf(message, options.expanded);
	const pad = " ".repeat(options.outputPad);
	const elbow = `${pad}  ${theme.fg("dim", "└")} `;
	const under = `${pad}${" ".repeat(LEAD)}`;
	return {
		render: (width) => {
			const room = Math.max(1, width - options.outputPad - LEAD);
			const body = (view.open ? expandedParts().flatMap((part) => part.render(room)) : stacked(lines, room)).map((line, index) => `${index === 0 ? elbow : under}${line}`);
			return [`${pad}${header}`, ...body].map((line) => truncateToWidth(line, width));
		},
		invalidate: () => parts?.forEach((part) => part.invalidate()),
		// The click is taken and the press is not: the press goes on to Pi, which opens a link under the pointer when it is released, and sends no click then.
		handleMouse: (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			view.open = !view.open;
			return { handled: true };
		},
	};
}
