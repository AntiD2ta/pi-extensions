import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesStashShortcutInput } from "../shortcuts.ts";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PowerlineQueueStore } from "../queue/store.ts";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import type { ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { subscribeGitUpdates, waitForGitUpdates } from "../git-status.ts";
import { NERD_ICONS } from "../icons.ts";
import { codingAgentModuleUrl } from "./pi-modules.ts";

const source = readFileSync(new URL("../index.ts", import.meta.url), "utf-8");

function projectSessionsPath(agentDir: string, cwd: string): string {
  const projectKey = cwd
    .replace(/^[/\\]+|[/\\]+$/g, "")
    .replace(/[/\\]+/g, "-");
  return join(agentDir, "sessions", `--${projectKey}--`);
}

function writeAgentSettings(agentDir: string): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ powerline: { welcome: false } }));
}

function writeStashHistory(agentDir: string, history: string[]): void {
  mkdirSync(join(agentDir, "powerline-footer"), { recursive: true });
  writeFileSync(join(agentDir, "powerline-footer", "stash-history.json"), JSON.stringify({ version: 1, history }));
}

function sessionLine(text: string, timestamp: number): string {
  return JSON.stringify({
    type: "message",
    message: { role: "user", content: text, timestamp },
    timestamp: new Date(timestamp).toISOString(),
  });
}

type FakeTheme = ReturnType<typeof fakeTheme>;
interface FakeComponent {
  render(width: number): string[];
  handleInput(data: string): void;
}
type CustomFactory = (
  tui: { requestRender(): void },
  theme: FakeTheme,
  keybindings: Record<string, never>,
  done: (result: unknown) => void,
) => FakeComponent;
interface FakeCtx {
  cwd: string;
  sessionManager?: { getCwd(): string };
  hasUI: boolean;
  isProjectTrusted(): boolean;
  callReadOnlyMcpTool?: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  model: { name: string; provider: string };
  modelRegistry: Record<string, never>;
  ui: {
    getEditorText(): string;
    setEditorText(next: string): void;
    setStatus(key: string, value: string | undefined): void;
    notify(message: string, level?: string): void;
    setWorkingMessage(): void;
    onTerminalInput(handler: (data: string) => unknown): () => void;
    custom(factory: CustomFactory): Promise<unknown>;
    select(): Promise<string>;
    setWidget(name: string, factory: ((tui: { requestRender(): void }, theme: FakeTheme) => { render(width: number): string[] }) | undefined): void;
    setFooter(factory?: (tui: { requestRender(): void }, theme: FakeTheme, provider: ReadonlyFooterDataProvider) => { dispose(): void }): void;
    setHeader(): void;
    setEditorComponent(factory?: (tui: object, theme: object, keybindings: object) => { render(width: number): string[]; setWorkingStatusIndicator(indicator: unknown): void }): void;
    getEditorComponent(): undefined;
  };
}
type TestHandler = (event: unknown, ctx: FakeCtx) => Promise<void> | void;
type TestCommand = { handler: (args: string, ctx: FakeCtx) => Promise<void> | void };
interface TestPi {
  on(name: string, handler: TestHandler): void;
  registerCommand(name: string, command: TestCommand): void;
  exec(command: string, args: string[], options?: { cwd?: string; timeout?: number }): Promise<{
    stdout: string; stderr: string; code: number; killed: boolean;
  }>;
  sendUserMessage(): void;
}

async function loadPowerline(agentDir: string) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const moduleUrl = new URL("../index.ts", import.meta.url);
  const mod = await import(`${moduleUrl.href}?stashTest=${Date.now()}-${Math.random()}`);
  return {
    extension: mod.default as (pi: TestPi) => void,
    restoreEnv: () => {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    },
  };
}

function fakeTheme() {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

function createFakePi() {
  const handlers = new Map<string, TestHandler>();
  const commands = new Map<string, TestCommand>();
  return {
    handlers,
    commands,
    pi: {
      on(name: string, handler: TestHandler) {
        handlers.set(name, handler);
      },
      registerCommand(name: string, command: TestCommand) {
        commands.set(name, command);
      },
      async exec(command: string, args: string[], options?: { cwd?: string; timeout?: number }) {
        const result = childProcess.spawnSync(command, args, { ...options, encoding: "utf8" });
        if (result.error) throw result.error;
        return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1, killed: !!result.signal };
      },
      sendUserMessage() {},
    },
  };
}

function createCtx(options: { cwd: string; text?: string; customInputs?: string[][]; footerData?: ReadonlyFooterDataProvider; theme?: FakeTheme } = { cwd: process.cwd() }) {
  let text = options.text ?? "";
  let terminalInput: ((data: string) => unknown) | null = null;
  const setEditorTextCalls: string[] = [];
  const notifications: { message: string; level?: string }[] = [];
  const statuses: Array<[string, string | undefined]> = [];
  const customTitles: string[] = [];
  const customInputs = [...(options.customInputs ?? [])];
  const widgets = new Map<string, { render(width: number): string[] }>();
  let footer: { dispose(): void } | undefined;
  let editorFactory: Parameters<FakeCtx["ui"]["setEditorComponent"]>[0];

  const ctx: FakeCtx = {
    cwd: options.cwd,
    sessionManager: { getCwd: () => options.cwd },
    hasUI: true,
    isProjectTrusted: () => true,
    model: { name: "test", provider: "test" },
    modelRegistry: {},
    ui: {
      getEditorText: () => text,
      setEditorText: (next: string) => {
        setEditorTextCalls.push(next);
        text = next;
      },
      setStatus: (key: string, value: string | undefined) => statuses.push([key, value]),
      notify: (message: string, level?: string) => notifications.push({ message, level }),
      setWorkingMessage() {},
      onTerminalInput: (handler: (data: string) => unknown) => {
        terminalInput = handler;
        return () => { terminalInput = null; };
      },
      custom: async (factory: CustomFactory) => new Promise((resolve) => {
        const done = (result: unknown) => resolve(result);
        const component = factory({ requestRender() {} }, fakeTheme(), {}, done);
        const rendered = component.render(80).join("\n");
        const title = rendered.includes("Stashed prompts") && rendered.includes("Recent project prompts")
          ? "Prompt history"
          : rendered.includes("Stash history")
            ? "Stash history"
            : rendered.includes("Recent project prompts")
              ? "Recent project prompts"
              : "unknown";
        customTitles.push(title);
        for (const input of customInputs.shift() ?? ["\r"]) {
          component.handleInput(input);
        }
      }),
      select: async () => "Insert",
      setWidget(name, factory) {
        if (factory) widgets.set(name, factory({ requestRender() {} }, options.theme ?? fakeTheme()));
        else widgets.delete(name);
      },
      setFooter(factory) {
        footer?.dispose();
        footer = factory && options.footerData ? factory({ requestRender() {} }, fakeTheme(), options.footerData) : undefined;
      },
      setHeader() {},
      setEditorComponent(factory) { editorFactory = factory; },
      getEditorComponent: () => undefined,
    },
  };

  return {
    ctx,
    get editorFactory() { return editorFactory; },
    widgets,
    disposeFooter: () => ctx.ui.setFooter(undefined),
    get text() { return text; },
    setEditorTextCalls,
    notifications,
    statuses,
    customTitles,
    sendTerminalInput: (data: string) => {
      assert.ok(terminalInput, "expected terminal input handler to be installed");
      return terminalInput(data);
    },
  };
}

test("Powerline keeps Pi's working indicator in the editor top border", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "powerline-working-border-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeAgentSettings(root);
  const { extension, restoreEnv } = await loadPowerline(root);
  t.after(restoreEnv);
  const fake = createFakePi();
  extension(fake.pi);
  const runtime = createCtx({ cwd: root });
  await fake.handlers.get("session_start")?.({ reason: "resume" }, runtime.ctx);
  assert.ok(runtime.editorFactory);
  const { KeybindingsManager } = await import(codingAgentModuleUrl("core/keybindings.js"));
  const editor = runtime.editorFactory(
    { terminal: { columns: 80, rows: 24 }, requestRender() {} },
    { borderColor: (text: string) => text },
    KeybindingsManager.create(),
  );
  editor.setWorkingStatusIndicator({
    renderInBorder: () => "Working",
    renderSpinnerInBorder: () => "*",
  });
  assert.match(editor.render(80)[0] ?? "", /Working/);
  (editor as typeof editor & { setText(text: string): void }).setText("x".repeat(1300));
  assert.match(editor.render(80)[0] ?? "", /Working/);
});

test("Git rendering reuses the cwd-owned provider only on demand and refreshes across sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "powerline-git-display-"));
  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  for (const [cwd, branch, host] of [[repoA, "branch-a", "github.com"], [repoB, "branch-b", "gitlab.com"]]) {
    mkdirSync(cwd);
    childProcess.execFileSync("git", ["init", "-q", "-b", branch], { cwd });
    childProcess.execFileSync("git", ["remote", "add", "origin", `https://${host}/owner/repo`], { cwd });
  }
  writeFileSync(join(repoA, "dirty"), "untracked");
  const oldFonts = process.env.POWERLINE_NERD_FONTS;
  process.env.POWERLINE_NERD_FONTS = "1";
  const { extension, restoreEnv } = await loadPowerline(root);
  const fake = createFakePi();
  let providerCwd = repoA;
  let allowBranchRead = false;
  const listeners = new Set<() => void>();
  const footerData: ReadonlyFooterDataProvider = {
    getGitBranch() {
      assert.ok(allowBranchRead, "unused Git must not read Pi's branch getter");
      return readFileSync(join(providerCwd, ".git", "HEAD"), "utf8").trim().replace("ref: refs/heads/", "");
    },
    getExtensionStatuses: () => new Map(),
    getAvailableProviderCount: () => 0,
    onBranchChange(callback) { listeners.add(callback); return () => { listeners.delete(callback); }; },
  };
  const spawn = childProcess.spawn;
  const calls: Parameters<typeof spawn>[] = [];
  t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    calls.push(args);
    return spawn(...args);
  });
  syncBuiltinESMExports();
  let runtime: ReturnType<typeof createCtx> | undefined;
  const layout = { left: ["git"], right: [], secondary: [] };
  const hiddenCounts = { showStaged: false, showUnstaged: false, showUntracked: false, showPullRequest: false };
  const start = async (powerline: Record<string, unknown>, cwd = repoA) => {
    runtime?.disposeFooter();
    // Mirror Pi's applyRuntimeSettings -> bindExtensions -> session_start ordering.
    providerCwd = cwd;
    writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: { welcome: false, layout, ...powerline } }));
    runtime = createCtx({ cwd, footerData, theme: { ...fakeTheme(), fg: (color, text) => `<${color}>${text}</${color}>` } });
    await fake.handlers.get("session_start")?.({ reason: "resume" }, runtime.ctx);
    calls.length = 0;
  };
  const render = () => runtime!.widgets.get("powerline-top")!.render(240).join("\n");
  try {
    extension(fake.pi);
    for (const settings of [
      { preset: "full", layout: undefined, disabledSegments: ["git"] },
      { layout: { left: ["model"], right: [], secondary: [] } },
      { git: { ...hiddenCounts, showBranch: false, hostIcon: true } },
    ]) {
      await start(settings);
      render();
      await waitForGitUpdates();
      assert.deepEqual(calls, [], "no Git process for absent, disabled, or wholly hidden Git");
    }
    t.diagnostic("Unused Git: provider getter forbidden; no Git subprocesses in disabled/omitted/hidden layouts");
    allowBranchRead = true;
    for (const polling of ["off", "branch", "full"]) {
      await start({ git: { ...hiddenCounts, polling } });
      assert.match(render(), /branch-a/);
      await waitForGitUpdates();
      const pinRead = ["config", "--local", "--get", "branch.branch-a.pi-issue"];
      assert.deepEqual(calls.map(([, args]) => args), polling === "off" ? []
        : polling === "full" ? [["status", "--porcelain"], pinRead] : [pinRead]);
      t.diagnostic(`Attached ${polling}: ${calls.map(([, args]) => args?.join(" ")).join(", ") || "no subprocesses"}`);
    }
    assert.match(render(), /<warning>[^<]*branch-a<\/warning>/, "full mode keeps dirty coloring with hidden counts");
    fs.unlinkSync(join(repoA, "dirty"));
    for (const notify of listeners) notify();
    assert.match(render(), /<warning>[^<]*branch-a<\/warning>/, "same-cwd refresh serves stale counts");
    await waitForGitUpdates();
    assert.match(render(), /<success>[^<]*branch-a<\/success>/);

    writeFileSync(join(repoA, "dirty"), "untracked again");
    await start({ git: { hostIcon: true, showPullRequest: false } });
    render();
    await waitForGitUpdates();
    assert.ok(render().includes(NERD_ICONS.github));
    assert.match(render(), /<warning>/);
    await start({ git: { hostIcon: true, showPullRequest: false } }, repoB);
    const immediate = render();
    assert.match(immediate, /branch-b/);
    assert.doesNotMatch(immediate, /branch-a|<warning>/);
    assert.ok(!immediate.includes(NERD_ICONS.github));
    await waitForGitUpdates();
    assert.ok(render().includes(NERD_ICONS.gitlab));
    assert.ok(calls.every(([, , options]) => options?.cwd === repoB), "status and host reads use ctx.cwd, not ambient cwd");
    runtime!.disposeFooter();
    assert.equal(listeners.size, 0, "footer disposal unsubscribes branch notifications");
  } finally {
    await waitForGitUpdates();
    runtime?.disposeFooter();
    if (runtime) await fake.handlers.get("session_shutdown")?.({}, runtime.ctx);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (oldFonts === undefined) delete process.env.POWERLINE_NERD_FONTS;
    else process.env.POWERLINE_NERD_FONTS = oldFonts;
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("footer queue demand follows resolved layout while preview and picker stay independent", async () => {
  for (const powerline of [
    { preset: "full", disabledSegments: ["queue"] },
    { layout: { left: ["model"], right: [], secondary: [] } },
    { layout: { left: [], right: [], secondary: ["queue"] } },
  ]) {
    const root = mkdtempSync(join(tmpdir(), "powerline-queue-display-"));
    writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: { welcome: false, ...powerline } }));
    const inbox = join(root, "powerline-footer", "inbox.jsonl");
    const store = new PowerlineQueueStore(inbox, join(root, "projects.json"));
    store.add({ text: "independent preview", source: { cwd: root }, target: { kind: "global" }, intent: "follow-up" });
    const { extension, restoreEnv } = await loadPowerline(root);
    const fake = createFakePi();
    const runtime = createCtx({ cwd: root, customInputs: [["\x1b"]] });
    const originalRead = fs.readFileSync;
    try {
      extension(fake.pi);
      await fake.handlers.get("session_start")?.({ reason: "resume" }, runtime.ctx);
      const denied = Object.assign(new Error("inbox denied"), { code: "EACCES" });
      fs.readFileSync = ((path, ...args) => {
        if (path === inbox) throw denied;
        return Reflect.apply(originalRead, fs, [path, ...args]);
      }) as typeof fs.readFileSync;
      syncBuiltinESMExports();
      const renderFooter = () => runtime.widgets.get("powerline-top")!.render(120);
      if (powerline.layout?.secondary.includes("queue")) assert.throws(renderFooter, denied);
      else assert.doesNotThrow(renderFooter);
      assert.throws(() => runtime.widgets.get("powerline-queue-preview")!.render(120), denied);
      fs.readFileSync = originalRead;
      syncBuiltinESMExports();
      assert.match(runtime.widgets.get("powerline-queue-preview")!.render(120).join("\n"), /queued: independent preview/);
      await fake.commands.get("queue")!.handler("", runtime.ctx);
      assert.equal(runtime.customTitles.length, 1, "queue picker opens independently of footer layout");
    } finally {
      fs.readFileSync = originalRead;
      syncBuiltinESMExports();
      await fake.handlers.get("session_shutdown")?.({}, runtime.ctx);
      await waitForGitUpdates();
      restoreEnv();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("stash shortcut matches Cmd+B without consuming the retired Alt+S encodings", () => {
  assert.equal(matchesStashShortcutInput("\x1b[98;9u"), true);
  assert.equal(matchesStashShortcutInput("\x1b[98;9:2u"), true);

  for (const data of [
    "ß",
    "\x1bs",
    "\x1bS",
    "\x1b[115;3u",
    "\x1b[83;3u",
    "\x1b[27;3;115~",
    "\x1b[27;3;83~",
    "\x1b[98;5u",
  ]) {
    assert.equal(matchesStashShortcutInput(data), false, data);
  }
});

test("stash shortcut stays in terminal/editor fallback routing", () => {
  assert.doesNotMatch(source, /pi\.registerShortcut\("alt\+s"/);
  assert.match(source, /matchesStashShortcutInput\(data\)/);
  assert.match(source, /ctx\.ui\.onTerminalInput\(\(data: string\) =>/);
  assert.match(source, /if \(isStashShortcutInput\(data\)\)/);
  assert.match(source, /function stashOrRestoreEditorText\(ctx: any\): void/);
  assert.match(source, /function isPromptHistoryShortcutInput\(data: string\): boolean/);
  assert.match(source, /matchesConfiguredShortcut\(data, resolvedShortcuts\.stashHistory\)/);
  assert.doesNotMatch(source, /data === "\\x1b\\b"/);
  assert.doesNotMatch(source, /data === "\\x1b\\x7f"/);
});

test("agent_end leaves an active stash untouched until explicit restore", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "powerline-stash-agent-end-"));
  const cwd = mkdtempSync(join(tmpdir(), "powerline-stash-cwd-"));
  writeAgentSettings(agentDir);
  const { extension, restoreEnv } = await loadPowerline(agentDir);

  try {
    const fake = createFakePi();
    extension(fake.pi);
    const runtime = createCtx({ cwd, text: "draft to keep" });
    await fake.handlers.get("session_start")?.({ reason: "resume" }, runtime.ctx);

    runtime.sendTerminalInput("\x1b[98;9u");
    assert.equal(runtime.text, "");
    assert.deepEqual(runtime.statuses.at(-1), ["stash", "stash"]);

    runtime.setEditorTextCalls.length = 0;
    await fake.handlers.get("agent_end")?.({}, runtime.ctx);
    assert.deepEqual(runtime.setEditorTextCalls, []);
    assert.equal(runtime.text, "");
    assert.deepEqual(runtime.statuses.at(-1), ["stash", "stash"]);
    assert.equal(runtime.notifications.some((entry) => entry.message === "Stash restored"), false);

    runtime.sendTerminalInput("\x1b[98;9u");
    assert.equal(runtime.text, "draft to keep");
    assert.deepEqual(runtime.statuses.at(-1), ["stash", undefined]);
    assert.equal(runtime.notifications.some((entry) => entry.message === "Stash restored"), true);
  } finally {
    restoreEnv();
  }
});

test("stash history can open stashed prompts without reading project JSONL", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "powerline-stash-history-fast-"));
  const cwd = "/tmp/powerline-stash-history-cwd";
  writeAgentSettings(agentDir);
  writeStashHistory(agentDir, ["saved stash"]);
  const sessionsPath = projectSessionsPath(agentDir, cwd);
  mkdirSync(sessionsPath, { recursive: true });
  writeFileSync(join(sessionsPath, "broken.jsonl"), '{"type":"message","message":{"role":"user",');
  const { extension, restoreEnv } = await loadPowerline(agentDir);

  try {
    const fake = createFakePi();
    extension(fake.pi);
    const runtime = createCtx({ cwd, customInputs: [["\r"], ["\r"]] });
    await fake.commands.get("stash-history")?.handler("", runtime.ctx);

    assert.deepEqual(runtime.customTitles, ["Prompt history", "Stash history"]);
    assert.equal(runtime.text, "saved stash");
    assert.equal(runtime.notifications.some((entry) => entry.level === "warning"), false);
  } finally {
    restoreEnv();
  }
});

test("stash history loads project prompts on demand from bounded newest files", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "powerline-project-history-"));
  const cwd = "/tmp/powerline-project-history-cwd";
  writeAgentSettings(agentDir);
  writeStashHistory(agentDir, ["saved stash"]);
  const sessionsPath = projectSessionsPath(agentDir, cwd);
  mkdirSync(sessionsPath, { recursive: true });

  const now = Date.now();
  for (let i = 0; i < 50; i += 1) {
    const filePath = join(sessionsPath, `recent-${String(i).padStart(2, "0")}.jsonl`);
    writeFileSync(filePath, `${sessionLine(`project prompt ${i}`, now - i)}\n`);
    const mtime = new Date(now - i * 1000);
    utimesSync(filePath, mtime, mtime);
  }
  const oldBrokenPath = join(sessionsPath, "old-broken.jsonl");
  writeFileSync(oldBrokenPath, '{"type":"message","message":{"role":"user",');
  const oldTime = new Date(now - 100_000);
  utimesSync(oldBrokenPath, oldTime, oldTime);

  const { extension, restoreEnv } = await loadPowerline(agentDir);

  try {
    const fake = createFakePi();
    extension(fake.pi);
    const runtime = createCtx({ cwd, customInputs: [["\x1b[B", "\r"], ["\r"]] });
    await fake.commands.get("stash-history")?.handler("", runtime.ctx);

    assert.deepEqual(runtime.customTitles, ["Prompt history", "Recent project prompts"]);
    assert.equal(runtime.text, "project prompt 0");
    assert.equal(runtime.notifications.some((entry) => entry.level === "warning"), false);
  } finally {
    restoreEnv();
  }
});

test("/issue pins a GitHub or Linear link to this branch even without a PR", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "powerline-issue-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  childProcess.execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: root });
  childProcess.execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=[EMAIL]", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture"], { cwd: root });
  childProcess.execFileSync("git", ["-c", "tag.gpgSign=false", "tag", "feature"], { cwd: root });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: {
    welcome: false, layout: { left: ["git"] }, git: { polling: "branch", showPullRequest: false },
  } }));
  const { extension, restoreEnv } = await loadPowerline(root);
  const fake = createFakePi();
  let branch = "feature";
  const listeners = new Set<() => void>();
  const runtime = createCtx({ cwd: root, footerData: {
    getGitBranch: () => branch, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 0,
    onBranchChange(callback) { listeners.add(callback); return () => { listeners.delete(callback); }; },
  } });
  t.after(resetCapabilitiesCache);
  setCapabilities({ images: null, trueColor: true, hyperlinks: true });
  const spawn = childProcess.spawn;
  const lookups: Parameters<typeof spawn>[] = [];
  t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    if (args[0] !== "gh") return spawn(...args);
    lookups.push(args);
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true }) as ReturnType<typeof spawn>;
    queueMicrotask(() => {
      proc.emit("spawn");
      const number = args[1]?.[2];
      if (number === "49") childProcess.execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/other"], { cwd: root });
      if (number !== "46") proc.stdout.emit("data", `https://github.com/upstream/project/issues/${number === "47" ? "48" : number}\n`);
      proc.emit("close", number === "46" ? 1 : 0);
    });
    return proc;
  });
  syncBuiltinESMExports();
  const render = () => runtime.widgets.get("powerline-top")!.render(200).join("\n");
  try {
    extension(fake.pi);
    await fake.handlers.get("session_start")!({ reason: "resume" }, runtime.ctx);
    const issue = fake.commands.get("issue");
    assert.ok(issue, "expected /issue command");
    const refreshed = async () => { render(); await waitForGitUpdates(); return render(); };
    await issue.handler("https://github.com/owner/repo/issues/27", runtime.ctx);
    assert.ok((await refreshed()).includes("\x1b]8;;https://github.com/owner/repo/issues/27\x1b\\"));
    assert.match(render(), /repo#27/);

    await issue.handler("#45", runtime.ctx);
    assert.ok((await refreshed()).includes("\x1b]8;;https://github.com/upstream/project/issues/45\x1b\\"));
    assert.deepEqual(lookups[0]?.[1], ["issue", "view", "45", "--json", "url", "--jq", ".url"]);
    assert.equal(lookups[0]?.[2]?.cwd, root);
    await issue.handler("#46", runtime.ctx);
    await issue.handler("#47", runtime.ctx);
    assert.match(await refreshed(), /upstream\/project#45/, "failed and mismatched lookups keep the pin");
    assert.equal(lookups.length, 3);

    await issue.handler("#49", runtime.ctx);
    childProcess.execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/feature"], { cwd: root });
    await fake.handlers.get("session_start")!({ reason: "resume" }, runtime.ctx);
    assert.match(await refreshed(), /upstream\/project#45/, "switching branches during a lookup keeps the pin");

    await issue.handler("OSS-666", runtime.ctx);
    assert.match(runtime.notifications.at(-1)?.message ?? "", /Paste the full Linear issue URL/);
    assert.match(render(), /upstream\/project#45/);
    assert.equal(lookups.length, 4, "a Linear ID never invokes GitHub lookup");

    const linear = "https://linear.app/workspace/issue/OSS-123/task";
    await issue.handler(linear, runtime.ctx);
    assert.ok((await refreshed()).includes(`\x1b]8;;${linear}\x1b\\`));
    assert.match(render(), /OSS-123/);
    assert.doesNotMatch(render(), /repo#27/);

    await issue.handler("https://github.com/owner/repo/pull/27", runtime.ctx);
    await issue.handler("https://linear.app/workspace/issue/OSS-456/a\x1bb", runtime.ctx);
    assert.match(render(), /OSS-123/, "invalid URLs leave the pin alone");

    branch = "other";
    for (const notify of listeners) notify();
    assert.doesNotMatch(await refreshed(), /OSS-123/);
    branch = "feature";
    for (const notify of listeners) notify();
    await fake.handlers.get("session_start")!({ reason: "resume" }, runtime.ctx);
    assert.match(await refreshed(), /OSS-123/, "returning to the branch in another session restores the pin");

    await issue.handler("clear", runtime.ctx);
    assert.doesNotMatch(await refreshed(), /OSS-123/);

    const command = `git config --local --replace-all branch.feature.pi-issue ${linear}`;
    childProcess.execFileSync("git", command.split(" ").slice(1), { cwd: root });
    await fake.handlers.get("tool_result")?.({ toolName: "bash", input: { command } }, runtime.ctx);
    assert.match(await refreshed(), /OSS-123/, "agent workflow updates the footer after writing the same local pin");
    const configFile = join(root, ".git", "config");
    const original = readFileSync(configFile);
    try {
      writeFileSync(configFile, "[invalid\n");
      await fake.handlers.get("tool_result")?.({ toolName: "bash", input: { command: "git config --get branch.feature.pi-issue" } }, runtime.ctx);
      assert.match(await refreshed(), /OSS-123/, "a failed Bash-triggered pin read preserves the known pin");
    } finally {
      writeFileSync(configFile, original);
    }
  } finally {
    runtime.disposeFooter();
    await fake.handlers.get("session_shutdown")?.({}, runtime.ctx);
    await waitForGitUpdates();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    restoreEnv();
  }
});

test("/issue verifies the repo's Linear workspace before resolving an exact issue ID", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "powerline-linear-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  childProcess.execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: root });
  writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: {
    welcome: false, layout: { left: ["git"] }, git: { polling: "branch", showPullRequest: false },
  } }));
  const { extension, restoreEnv } = await loadPowerline(root);
  const fake = createFakePi();
  const runtime = createCtx({ cwd: root, footerData: {
    getGitBranch: () => "feature", getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 0,
    onBranchChange: () => () => {},
  } });
  const calls: Array<[string, Record<string, unknown>]> = [];
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  const teamId = "00000000-0000-4000-8000-000000000002";
  let connectedId = "other-workspace";
  let connectedUrl = "https://linear.app/workspace";
  let issueUrl = "https://linear.app/workspace/issue/OSS-667/different-issue";
  let issueTeamId = teamId;
  let issueFound = true;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let pauseWorkspace = false;
  runtime.ctx.callReadOnlyMcpTool = async (name, args) => {
    calls.push([name, args]);
    if (pauseWorkspace && name === "mcp__linear__GetCurrentUser") {
      started.resolve();
      await release.promise;
    }
    // The server sends YAML text and the same data as structuredContent, which Pi wraps in its own structuredContent.
    const structuredContent = name === "mcp__linear__GetCurrentUser"
      ? { user: { id: "user", organization: { id: connectedId, url: connectedUrl } } }
      : { entities: issueFound ? [{ id: "issue", type: "Issue", url: issueUrl, team: { id: issueTeamId, key: "OSS" } }] : [] };
    return { isError: false, result: { structuredContent: { content: [{ type: "text", text: "YAML, not JSON" }], structuredContent } } };
  };
  const pinned = () => childProcess.execFileSync("git", ["config", "--local", "--get", "branch.feature.pi-issue"], { cwd: root, encoding: "utf8" }).trim();
  const original = "https://github.com/owner/repo/issues/27";
  try {
    extension(fake.pi);
    await fake.handlers.get("session_start")!({ reason: "resume" }, runtime.ctx);
    const command = fake.commands.get("issue")!;
    await command.handler(original, runtime.ctx);
    await command.handler("OSS-666", runtime.ctx);
    assert.deepEqual(calls, [], "missing repo policy never queries Linear");
    assert.equal(pinned(), original);

    mkdirSync(join(root, "docs", "agents"), { recursive: true });
    writeFileSync(join(root, "docs", "agents", "issue-tracker.md"), `# Issue tracker: Linear\n\n## Repository binding\n\nExpected workspace: \`${workspaceId}\`,\n\`https://linear.app/workspace\`.\nTeam: OSS, ID \`${teamId}\`.\n`);
    await command.handler("OSS-666", runtime.ctx);
    assert.deepEqual(calls, [["mcp__linear__GetCurrentUser", { select: { organization: true } }]], "workspace mismatch blocks issue lookup");
    assert.equal(pinned(), original);

    connectedId = workspaceId;
    await command.handler("OSS-666", runtime.ctx);
    assert.deepEqual(calls.slice(-2), [
      ["mcp__linear__GetCurrentUser", { select: { organization: true } }],
      ["mcp__linear__RetrieveEntities", { entities: [{ type: "Issue", id: "OSS-666" }], selectByType: { Issue: { url: true, team: true } } }],
    ]);
    assert.equal(pinned(), original, "the returned URL must match the requested ID");

    issueUrl = "https://linear.app/different-workspace/issue/OSS-666/task";
    await command.handler("OSS-666", runtime.ctx);
    assert.equal(pinned(), original, "the returned URL must match the workspace");
    issueUrl = "https://linear.app/workspace/issue/OSS-666/task";
    issueTeamId = "different-team";
    await command.handler("OSS-666", runtime.ctx);
    assert.equal(pinned(), original, "the returned team must match the repo binding");

    issueTeamId = teamId;
    connectedUrl = "https://linear.app/other-workspace";
    await command.handler("OSS-666", runtime.ctx);
    assert.equal(pinned(), original, "the connected workspace URL must match the repo binding");

    connectedUrl = "https://linear.app/workspace";
    issueFound = false;
    await command.handler("OSS-666", runtime.ctx);
    assert.equal(pinned(), original, "an unknown issue is not pinned");

    issueFound = true;
    await command.handler("OSS-666", runtime.ctx);
    assert.equal(pinned(), issueUrl);

    pauseWorkspace = true;
    const pending = command.handler("OSS-666", runtime.ctx);
    await started.promise;
    await command.handler(original, runtime.ctx);
    release.resolve();
    await pending;
    assert.equal(pinned(), original, "a late lookup cannot overwrite a newer manual pin");
  } finally {
    runtime.disposeFooter();
    await fake.handlers.get("session_shutdown")?.({}, runtime.ctx);
    await waitForGitUpdates();
    restoreEnv();
  }
});

test("footer discovers PRs only for visible branches and refreshes while idle", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "powerline-pr-display-"));
  childProcess.execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: root });
  const { extension, restoreEnv } = await loadPowerline(root);
  const fake = createFakePi();
  let branch = "feature";
  const listeners = new Set<() => void>();
  const footerData: ReadonlyFooterDataProvider = {
    getGitBranch: () => branch, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 0,
    onBranchChange(callback) { listeners.add(callback); return () => { listeners.delete(callback); }; },
  };
  let state = "OPEN";
  const issueUrl = "https://github.com/owner/repo/issues/27";
  let closingIssuesReferences = [{ url: issueUrl }];
  const spawn = childProcess.spawn;
  const calls: Parameters<typeof spawn>[] = [];
  t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    calls.push(args);
    if (args[0] !== "gh") return spawn(...args);
    const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => true }) as ReturnType<typeof childProcess.spawn>;
    queueMicrotask(() => {
      proc.emit("spawn");
      proc.stdout.emit("data", JSON.stringify({ number: branch === "feature" ? 123 : 124, url: `https://github.com/owner/repo/pull/${branch === "feature" ? 123 : 124}`, state, closingIssuesReferences }));
      proc.emit("close", 0);
    });
    return proc;
  });
  syncBuiltinESMExports();
  t.after(resetCapabilitiesCache);
  setCapabilities({ images: null, trueColor: true, hyperlinks: true });
  let runtime: ReturnType<typeof createCtx> | undefined;
  const start = async (git: Record<string, unknown>, disabledSegments: string[] = []) => {
    runtime?.disposeFooter();
    writeFileSync(join(root, "settings.json"), JSON.stringify({ powerline: {
      welcome: false, layout: { left: ["git"], right: [], secondary: [] }, disabledSegments,
      git: { polling: "branch", ...git },
    } }));
    runtime = createCtx({ cwd: root, footerData });
    await fake.handlers.get("session_start")?.({ reason: "resume" }, runtime.ctx);
    calls.length = 0;
  };
  const render = () => runtime!.widgets.get("powerline-top")!.render(200).join("\n");
  try {
    extension(fake.pi);
    for (const [git, disabled] of [
      [{ showPullRequest: false }, []], [{ polling: "off" }, []],
      [{ showBranch: false, showStaged: false, showUnstaged: false, showUntracked: false }, []], [{}, ["git"]],
    ] as const) {
      await start(git, [...disabled]);
      render();
      await waitForGitUpdates();
      assert.equal(calls.filter(([command]) => command === "gh").length, 0);
    }
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    await start({});
    render();
    await waitForGitUpdates();
    const linked = render();
    assert.match(linked, /PR #123.*Issue #27/);
    assert.ok(linked.includes("\x1b]8;;https://github.com/owner/repo/pull/123\x1b\\"));
    assert.ok(linked.includes(`\x1b]8;;${issueUrl}\x1b\\`));
    assert.ok(calls.every(([, , options]) => options?.cwd === root));

    const pin = fake.commands.get("issue")!;
    await pin.handler("https://linear.app/workspace/issue/OSS-123", runtime!.ctx);
    render();
    await waitForGitUpdates();
    assert.match(render(), /PR #123.*OSS-123/);
    assert.doesNotMatch(render(), /Issue #27/);
    await pin.handler("clear", runtime!.ctx);
    render();
    await waitForGitUpdates();
    assert.match(render(), /PR #123.*Issue #27/);

    await fake.handlers.get("tool_result")?.({ toolName: "bash", input: { command: "git pull" } }, runtime!.ctx);
    assert.match(render(), /PR #123/, "same-branch Git commands preserve the PR label");
    await waitForGitUpdates();
    assert.equal(calls.filter(([command]) => command === "gh").length, 2);
    assert.doesNotMatch(runtime!.widgets.get("powerline-top")!.render(10).join("\n"), /PR #123/);

    let refreshes = 0;
    t.after(subscribeGitUpdates(() => { refreshes++; }));
    state = "CLOSED";
    t.mock.timers.tick(60_000);
    assert.ok(refreshes > 0, "idle cache expiry requests a footer repaint");
    render();
    await waitForGitUpdates();
    assert.doesNotMatch(render(), /PR #123/, "a PR closed outside Pi disappears after an idle refresh");
    assert.equal(calls.filter(([command]) => command === "gh").length, 3);

    state = "OPEN";
    t.mock.timers.tick(60_000);
    render();
    await waitForGitUpdates();
    assert.match(render(), /PR #123/);
    closingIssuesReferences = [{ url: issueUrl }, { url: "https://github.com/owner/elsewhere/issues/27" }];
    branch = "other";
    const previousCalls = calls.length;
    for (const listener of listeners) listener();
    await waitForGitUpdates();
    assert.ok(calls.slice(previousCalls).some(([command, args]) => command === "git" && args?.includes("branch.other.pi-issue")),
      "a confirmed branch change refreshes the pin without a render");
    assert.doesNotMatch(render(), /PR #123/);
    await waitForGitUpdates();
    assert.doesNotMatch(render(), /PR #123/);
    assert.match(render(), /PR #124/);
    assert.doesNotMatch(render(), /Issue #27|repo#27|elsewhere#27/, "multiple closing issues do not hide the PR or pick a winner");

    await fake.handlers.get("session_shutdown")?.({}, runtime!.ctx);
    const callsAtShutdown = calls.length;
    t.mock.timers.tick(60_000);
    await waitForGitUpdates();
    assert.equal(calls.length, callsAtShutdown, "session shutdown stops polling before the footer is disposed");
  } finally {
    runtime?.disposeFooter();
    if (runtime) await fake.handlers.get("session_shutdown")?.({}, runtime.ctx);
    await waitForGitUpdates();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
