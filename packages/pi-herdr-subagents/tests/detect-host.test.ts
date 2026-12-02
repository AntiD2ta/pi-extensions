import assert from "node:assert/strict";
import test from "node:test";

import { detectHost } from "../host.ts";

test("T3 wins over every other host", () => {
	assert.equal(
		detectHost({ T3CODE_THREAD_ID: "thread-1", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HC_TERMINAL_ID: "t1" }),
		"t3",
	);
});

test("Herdr TUI wins over the App because a TUI inside an App terminal inherits HC_TERMINAL_ID", () => {
	assert.equal(detectHost({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HC_TERMINAL_ID: "t1" }), "tui");
});

test("the App is detected from its terminal id", () => {
	assert.equal(detectHost({ HC_TERMINAL_ID: "t1w" }), "app");
});

test("the TUI needs both HERDR_ENV=1 and a pane id", () => {
	assert.equal(detectHost({ HERDR_ENV: "1" }), undefined);
	assert.equal(detectHost({ HERDR_PANE_ID: "w1:p1" }), undefined);
	assert.equal(detectHost({ HERDR_ENV: "0", HERDR_PANE_ID: "w1:p1" }), undefined);
	assert.equal(detectHost({ HERDR_ENV: "0", HERDR_PANE_ID: "w1:p1", HC_TERMINAL_ID: "t1" }), "app");
});

test("an empty variable counts as unset", () => {
	assert.equal(detectHost({ T3CODE_THREAD_ID: "", HC_TERMINAL_ID: "" }), undefined);
});

test("no host variables means no host", () => {
	assert.equal(detectHost({}), undefined);
});
