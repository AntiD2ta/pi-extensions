import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { getMarkdownTheme, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import {
  Container,
  getKeybindings,
  stripTerminalSequences,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  type Terminal,
} from "@earendil-works/pi-tui";
import { unregisterUserMessageRenderPrototypePatch } from "../src/user-message-box-patch.ts";
import {
  patchNativeUserMessagePrototype,
  type PatchableUserMessagePrototype,
  type UserMessageTheme,
} from "../src/user-message-box-renderer.ts";

// These tests run Pi's own user message and fullscreen components, patched the way the extension patches them.
// The pinned stock Pi has no fork-only `tui.altScreen.userPrompt` binding, so they cover the stock path. They also
// hold on a linked fork build, which reads one more mark, and on older Pi releases, which differ in whether regular
// mode drops the OSC 133 markers before the terminal.

initTheme("dark");

const CTRL_UP = "\x1b[1;5A";
const CTRL_DOWN = "\x1b[1;5B";
const OSC133 = "\x1b]133;";
const FORK_USER_MARK = "\x1b]133;P;pi-user\x07";

class FakeTerminal implements Terminal {
  readonly kittyProtocolActive = true;
  written = "";
  private input: ((data: string) => void) | undefined;

  constructor(readonly columns: number, readonly rows: number) {}

  start(onInput: (data: string) => void): void {
    this.input = onInput;
  }

  stop(): void {
    this.input = undefined;
  }

  sendInput(data: string): void {
    this.input?.(data);
  }

  async drainInput(): Promise<void> {}
  write(data: string): void {
    this.written += data;
  }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

function patchPiUserMessage(t: TestContext, getTheme: () => UserMessageTheme | undefined = () => undefined): void {
  const prototype = UserMessageComponent.prototype as unknown as PatchableUserMessagePrototype;
  patchNativeUserMessagePrototype(prototype, getTheme, () => true);
  t.after(() => unregisterUserMessageRenderPrototypePatch(prototype));
}

const drawn = (component: { render(width: number): readonly string[] }, width = 40): string[] =>
  component.render(width).map(stripTerminalSequences);

// Everything Pi's regular-mode screen sends to the terminal for one component.
function writtenInRegularMode(component: Container): string {
  const terminal = new FakeTerminal(40, 12);
  const screen = new TuiMainScreen(terminal);
  screen.addChild(component);
  screen.renderNow();
  return terminal.written;
}

// Whether regular mode drops Pi's own prompt markers (Pi 1.5.0 and later) or passes them to the terminal, where
// Rex and iTerm2 read 133;A as a new shell prompt and stop showing the working status. Read before any patching.
const piDropsPromptMarkers = !writtenInRegularMode(new UserMessageComponent("a prompt")).includes(OSC133);

test("Ctrl+Up and Ctrl+Down jump between boxed user prompts in Pi's fullscreen view", {
  skip: !piDropsPromptMarkers && "Pi passes OSC 133 markers to the terminal in regular mode before 1.5.0, so the box leaves them out",
}, (t) => {
  patchPiUserMessage(t);
  const terminal = new FakeTerminal(40, 8);
  const tui = new TuiAltScreen(terminal);
  t.after(() => tui.stop());
  const reply = (label: string) => new Text(Array.from({ length: 10 }, (_, index) => `${label} line ${index + 1}`).join("\n"), 0, 0);
  tui.addChild(new UserMessageComponent("first prompt"));
  tui.addChild(reply("first reply"));
  tui.addChild(new UserMessageComponent("second prompt"));
  tui.addChild(reply("second reply"));
  tui.start();
  tui.renderNow();

  const press = (key: string): string[] => {
    terminal.sendInput(key);
    tui.renderNow();
    return tui.getScreenLines().map(stripTerminalSequences);
  };

  const secondPrompt = press(CTRL_UP);
  assert.match(secondPrompt[0] ?? "", /^╭ user /);
  assert.ok(secondPrompt.some((line) => line.includes("second prompt")));

  const firstPrompt = press(CTRL_UP);
  assert.match(firstPrompt[0] ?? "", /^╭ user /);
  assert.ok(firstPrompt.some((line) => line.includes("first prompt")));
  assert.ok(!firstPrompt.some((line) => line.includes("second prompt")));

  const backToSecond = press(CTRL_DOWN);
  assert.match(backToSecond[0] ?? "", /^╭ user /);
  assert.ok(backToSecond.some((line) => line.includes("second prompt")));
});

test("the box marks its prompt zone exactly where the installed Pi drops the markers before the terminal", (t) => {
  patchPiUserMessage(t);
  const hasForkMark = Object.hasOwn(getKeybindings().getResolvedBindings(), "tui.altScreen.userPrompt");
  const lines = new UserMessageComponent("a prompt").render(40);

  if (!piDropsPromptMarkers) {
    assert.ok(!lines.join("").includes(OSC133), "Pi would write the markers to the terminal in regular mode");
    return;
  }
  // Stock Pi reads the zone markers alone and would pass the fork's extra mark on to the terminal.
  assert.ok(lines.find((line) => line.includes("╭"))?.startsWith(`\x1b]133;A\x07${hasForkMark ? FORK_USER_MARK : ""}╭`));
  assert.ok(lines.find((line) => line.includes("╰"))?.startsWith("\x1b]133;B\x07\x1b]133;C\x07╰"));
  assert.equal(lines.join("").split(FORK_USER_MARK).length - 1, hasForkMark ? 1 : 0);
});

test("regular mode draws a boxed prompt without sending OSC 133 markers to the terminal", (t) => {
  patchPiUserMessage(t);

  const written = writtenInRegularMode(new UserMessageComponent("a prompt"));

  assert.ok(written.includes("a prompt") && written.includes("╭"), "the boxed prompt reaches the terminal");
  assert.ok(!written.includes(OSC133), "no OSC 133 marker reaches the terminal");
});

test("repeated renders draw the same box and keep exactly one prompt zone", (t) => {
  patchPiUserMessage(t);
  const message = new UserMessageComponent("a prompt");
  const zoneMarkers = (lines: readonly string[]) => ["A", "B", "C"].map((mark) => lines.join("").split(`\x1b]133;${mark}\x07`).length - 1);
  const oneZone = piDropsPromptMarkers ? [1, 1, 1] : [0, 0, 0];

  const first = [...message.render(40)];
  assert.deepEqual(zoneMarkers(first), oneZone);
  assert.deepEqual([...message.render(40)], first, "an unchanged message draws the same box");
  message.invalidate();
  assert.deepEqual(zoneMarkers(message.render(40)), oneZone);
  assert.deepEqual(zoneMarkers(message.render(30)), oneZone);
});

test("the box keeps ordered-list markers and backslash escapes as Pi's own user message does", (t) => {
  patchPiUserMessage(t);
  const lines = new UserMessageComponent("1) one\n2) two\n\n\\*literal\\*").render(40).map(stripTerminalSequences);

  assert.ok(lines.some((line) => line.startsWith("│ 1) one")), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("│ 2) two")), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("│ \\*literal\\*")), lines.join("\n"));
});

test("the box applies the Markdown transformers that Pi hands to its user message", (t) => {
  patchPiUserMessage(t);
  const redact = (markdown: string) => markdown.replace("password", "[hidden]");
  const lines = new UserMessageComponent("the password is secret", getMarkdownTheme(), 1, [redact])
    .render(40)
    .map(stripTerminalSequences);

  assert.ok(lines.some((line) => line.startsWith("│ the [hidden] is secret")), lines.join("\n"));
});

// Pi invalidates its chat when a setting or the theme changes: `chatContainer.invalidate()` after a Mermaid mode
// change in `/settings`, `ui.invalidate()` after a theme change. Prompts that are already drawn must follow.
test("invalidating the chat redraws a boxed prompt with the setting that applies now, as for Pi's Mermaid toggle", (t) => {
  patchPiUserMessage(t);
  let mermaid = "on";
  const renderDiagrams = (markdown: string) => (mermaid === "on" ? markdown.replace("flowchart", "[rendered diagram]") : markdown);
  const chat = new Container();
  chat.addChild(new UserMessageComponent("flowchart", getMarkdownTheme(), 1, [renderDiagrams]));

  assert.ok(drawn(chat).some((line) => line.startsWith("│ [rendered diagram]")), drawn(chat).join("\n"));

  mermaid = "off";
  chat.invalidate();

  const afterToggle = drawn(chat);
  assert.ok(afterToggle.some((line) => line.startsWith("│ flowchart")), afterToggle.join("\n"));
  assert.ok(!afterToggle.some((line) => line.includes("[rendered diagram]")), afterToggle.join("\n"));
});

test("invalidating the chat also redraws an oversized prompt that Pi draws without the box", (t) => {
  patchPiUserMessage(t);
  let mermaid = "on";
  const renderDiagrams = (markdown: string) => (mermaid === "on" ? markdown.replaceAll("flowchart", "[rendered diagram]") : markdown);
  const chat = new Container();
  // More lines than the box rebuilds, so Pi's own Markdown draws it.
  chat.addChild(new UserMessageComponent("flowchart\n\n".repeat(1100), getMarkdownTheme(), 1, [renderDiagrams]));

  const before = drawn(chat);
  assert.ok(before.some((line) => line.includes("[rendered diagram]")));
  assert.ok(!before.some((line) => line.includes("╭")), "an oversized prompt is not boxed");

  mermaid = "off";
  chat.invalidate();

  const afterToggle = drawn(chat);
  assert.ok(afterToggle.some((line) => line.includes("flowchart")));
  assert.ok(!afterToggle.some((line) => line.includes("[rendered diagram]")));
});

test("invalidating the chat redraws a boxed prompt with the theme that is active now", (t) => {
  let accent = "red";
  // Pi hands extensions one theme object whose colors follow the active theme.
  const theme: UserMessageTheme = { fg: (color, text) => `<${accent}:${color}>${text}</>` };
  patchPiUserMessage(t, () => theme);
  const chat = new Container();
  chat.addChild(new UserMessageComponent("a prompt"));

  assert.ok(chat.render(40).some((line) => line.includes("<red:border>╭")));

  accent = "blue";
  chat.invalidate();

  const afterSwitch = chat.render(40);
  assert.ok(afterSwitch.some((line) => line.includes("<blue:border>╭")), afterSwitch.join("\n"));
  assert.ok(!afterSwitch.some((line) => line.includes("<red:")), afterSwitch.join("\n"));
});

test("an unchanged boxed prompt is not transformed again until Pi invalidates it", (t) => {
  patchPiUserMessage(t);
  let transforms = 0;
  const countTransforms = (markdown: string) => {
    transforms++;
    return markdown;
  };
  const chat = new Container();
  chat.addChild(new UserMessageComponent("a prompt", getMarkdownTheme(), 1, [countTransforms]));

  chat.render(40);
  const afterFirstRender = transforms;
  chat.render(40);
  chat.render(40);
  assert.equal(transforms, afterFirstRender, "unchanged renders reuse the drawn box");

  chat.invalidate();
  chat.render(40);
  assert.ok(transforms > afterFirstRender, "an invalidated prompt is transformed again");
});
