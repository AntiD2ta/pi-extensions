import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { getCdArgumentCompletions, registerCdCommand, resolveCdTarget, runCdCommand } from "../cd-command.ts";

const cdCommandSource = readFileSync(new URL("../cd-command.ts", import.meta.url), "utf-8");
const indexSource = readFileSync(new URL("../index.ts", import.meta.url), "utf-8");

test("resolveCdTarget supports current, relative, home, and invalid directories", () => {
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-root-"));
  const home = mkdtempSync(join(tmpdir(), "powerline-cd-home-"));
  const child = join(root, "child");
  const homeProject = join(home, "project");
  mkdirSync(child);
  mkdirSync(homeProject);
  writeFileSync(join(root, "file.txt"), "not a directory");

  assert.equal(resolveCdTarget("", root, home), null);
  assert.deepEqual(resolveCdTarget("child", root, home), { path: child });
  assert.deepEqual(resolveCdTarget("~/project", root, home), { path: homeProject });
  assert.deepEqual(resolveCdTarget("My\\ Folder", root, home), { error: `Directory does not exist: ${join(root, "My Folder")}` });
  assert.match(resolveCdTarget("missing", root, home)?.error ?? "", /Directory does not exist:/);
  assert.match(resolveCdTarget("file.txt", root, home)?.error ?? "", /Not a directory:/);
});

test("cd argument completions suggest directories and quick picks", () => {
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-complete-root-"));
  const home = mkdtempSync(join(tmpdir(), "powerline-cd-complete-home-"));
  mkdirSync(join(root, "child"));
  mkdirSync(join(root, "My Folder"));
  writeFileSync(join(root, "file.txt"), "not a directory");
  mkdirSync(join(home, "project"));

  const rootCompletions = getCdArgumentCompletions("", root, home);
  assert.ok(rootCompletions.some((item) => item.value === "../" && item.label === "../"));
  assert.ok(rootCompletions.some((item) => item.value === "~/" && item.label === "~/"));
  assert.ok(rootCompletions.some((item) => item.value === "child/" && item.label === "child/"));
  assert.ok(rootCompletions.some((item) => item.value === "My\\ Folder/" && item.label === "My Folder/"));
  assert.ok(!rootCompletions.some((item) => item.label === "file.txt"));

  if (process.platform !== "win32") {
    assert.deepEqual(
      getCdArgumentCompletions("~/p", root, home).map((item) => item.value),
      ["~/project/"],
    );
  }
});

test("cd command cleans up the forked session when switching is cancelled", async () => {
  const originalCwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-command-root-"));
  const target = join(root, "target");
  const sessionDir = join(root, "sessions");
  mkdirSync(target);

  const session = SessionManager.create(root, sessionDir);
  session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  session.appendMessage({ role: "assistant", content: "hi", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

  let switchedPath: string | undefined;
  const notifications: Array<{ message: string; type?: string }> = [];
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionFile: () => session.getSessionFile(),
    },
    ui: {
      notify(message: string, type?: string) {
        notifications.push({ message, type });
      },
    },
    waitForIdle: async () => {},
    switchSession: async (path: string) => {
      switchedPath = path;
      return { cancelled: true };
    },
  } as any;

  try {
    await runCdCommand("target", ctx);
  } finally {
    process.chdir(originalCwd);
  }

  assert.equal(process.cwd(), originalCwd);
  assert.ok(switchedPath, "switchSession should receive the forked session path");
  assert.equal(existsSync(switchedPath!), false);
  assert.deepEqual(notifications.at(-1), { message: "Directory change cancelled", type: "warning" });
});

test("cd command preserves the target session after a post-apply switch error", async () => {
  const originalCwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-post-apply-root-"));
  const target = join(root, "target");
  const sessionDir = join(root, "sessions");
  mkdirSync(target);

  const session = SessionManager.create(root, sessionDir);
  session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  session.appendMessage({ role: "assistant", content: "hi", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

  let switchedPath: string | undefined;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionFile: () => session.getSessionFile(),
    },
    ui: {
      notify() {},
    },
    waitForIdle: async () => {},
    switchSession: async (path: string, options: { withSession?: (ctx: any) => Promise<void> }) => {
      switchedPath = path;
      await options.withSession?.({
        cwd: target,
        ui: {
          notify() {},
          setTitle() {},
        },
      });
      throw new Error("post-apply failure");
    },
  } as any;

  try {
    await runCdCommand("target", ctx);
    assert.equal(realpathSync(process.cwd()), realpathSync(target));
    assert.ok(switchedPath, "switchSession should receive the forked session path");
    assert.equal(existsSync(switchedPath!), true);
  } finally {
    process.chdir(originalCwd);
  }
});

test("cd command uses session replacement instead of private cwd mutation", () => {
  assert.match(indexSource, /registerCdCommand\(pi, \(\) => currentCtx\?\.cwd \?\? process\.cwd\(\)\)/);
  assert.match(cdCommandSource, /SessionManager\.forkFrom\(sessionFile, resolved\.path, sessionDir\)/);
  assert.match(cdCommandSource, /ctx\.switchSession\(nextSessionFile!/);
  assert.match(cdCommandSource, /process\.chdir\(nextCtx\.cwd\)/);
  assert.doesNotMatch(cdCommandSource, /ctx\.cwd\s*=/);
});

// Runs `/cd` on a real Pi runtime, so Pi's own session switch decides which session directory the new session uses.
// The session directory is what `pi --session-dir <dir>` sets up. Pi keeps a relative one as typed, so that case
// first changes into the project folder, where the flag would be typed. Returns what `/resume` offers afterwards.
async function cdThroughPi(t: TestContext, options: { sessionDir: "absolute" | "relative" | "default" }) {
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-resume-"));
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  const target = join(root, "target");
  for (const dir of [agentDir, project, target]) mkdirSync(dir);

  const originalCwd = process.cwd();
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let runtime: AgentSessionRuntime | undefined;
  t.after(async () => {
    await runtime?.dispose();
    process.chdir(originalCwd);
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      // Untrusted, so Pi does not read the .agents/skills folders above the temp dir.
      settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
      resourceLoaderOptions: {
        extensionFactories: [(pi) => registerCdCommand(pi, () => cwd)],
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })), services, diagnostics: services.diagnostics };
  };

  if (options.sessionDir === "relative") process.chdir(project);
  const sessionDir = { absolute: join(root, "sessions"), relative: "sessions", default: undefined }[options.sessionDir];
  const original = SessionManager.create(project, sessionDir);
  original.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  original.appendMessage(fauxAssistantMessage("hi"));
  const originalSessionId = original.getSessionId();
  const created = await createAgentSessionRuntime(createRuntime, { cwd: project, agentDir, sessionManager: original });
  runtime = created;

  const reports: string[] = [];
  const ui = { notify: (message: string) => { reports.push(message); }, setTitle() {} } as unknown as ExtensionUIContext;
  // The command context Pi's print mode builds. Only waitForIdle and switchSession matter here.
  const bind = async () => {
    const { session } = created;
    await session.bindExtensions({
      uiContext: ui,
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (newSessionOptions) => created.newSession(newSessionOptions),
        fork: (entryId, forkOptions) => created.fork(entryId, forkOptions),
        navigateTree: (targetId, navigateOptions) => session.navigateTree(targetId, navigateOptions),
        switchSession: (sessionPath, switchOptions) => created.switchSession(sessionPath, switchOptions),
        reload: () => session.reload(),
      },
      onError: (error) => { reports.push(error.error); },
    });
  };
  created.setRebindSession(bind);
  await bind();

  await created.session.prompt(`/cd ${target}`);

  // The same two lookups Pi's `/resume` selector makes: the current folder, and every project.
  const resumed = created.session.sessionManager;
  return {
    reports,
    target,
    originalSessionId,
    sessionId: resumed.getSessionId(),
    cwd: resumed.getCwd(),
    processCwd: process.cwd(),
    currentFolder: await SessionManager.list(resumed.getCwd(), resumed.getCustomSessionDir()),
    allProjects: await SessionManager.listAll(resumed.getCustomSessionDir()),
  };
}

for (const { storage, sessionDir } of [
  { storage: "an explicit session directory", sessionDir: "absolute" },
  { storage: "a relative session directory", sessionDir: "relative" },
  { storage: "the default session folders", sessionDir: "default" },
] as const) {
  test(`a session forked by /cd shows in /resume with ${storage}`, async (t) => {
    const found = await cdThroughPi(t, { sessionDir });

    assert.notEqual(found.sessionId, found.originalSessionId, `/cd did not switch sessions: ${found.reports.join("; ")}`);
    assert.equal(realpathSync(found.cwd), realpathSync(found.target));
    assert.equal(realpathSync(found.processCwd), realpathSync(found.target), "the lookups run after /cd changed the process directory");
    assert.ok(found.currentFolder.some((session) => session.id === found.sessionId), "the current-folder view lists the forked session");
    assert.ok(found.allProjects.some((session) => session.id === found.sessionId), "the all-projects view lists the forked session");
  });
}

test("cd command forks into the target's own session folder when Pi reports no explicit session directory", async (t) => {
  // Pi 1.7 and earlier: the read-only session manager has getSessionDir() but no getCustomSessionDir(),
  // and /resume searches the folder of the new session file.
  const root = mkdtempSync(join(tmpdir(), "powerline-cd-earlier-pi-"));
  const agentDir = join(root, "agent");
  const target = join(root, "target");
  const sessionDir = join(root, "sessions");
  for (const dir of [agentDir, target]) mkdirSync(dir);
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  const session = SessionManager.create(root, sessionDir);
  session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  session.appendMessage(fauxAssistantMessage("hi"));
  let switchedPath: string | undefined;
  const ctx = {
    cwd: root,
    sessionManager: { getSessionFile: () => session.getSessionFile(), getSessionDir: () => sessionDir },
    ui: { notify() {} },
    waitForIdle: async () => {},
    switchSession: async (path: string) => {
      switchedPath = path;
      return { cancelled: false };
    },
  } as any;

  await runCdCommand("target", ctx);

  assert.ok(switchedPath, "switchSession should receive the forked session path");
  const inTargetFolder = await SessionManager.list(target);
  assert.deepEqual(inTargetFolder.map((info) => realpathSync(info.path)), [realpathSync(switchedPath)]);
});
