import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseGitIssue } from "./git-status.ts";
import type { GitIssue } from "./types.ts";

export type ReadOnlyMcpCall = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readResult(outcome: unknown): Record<string, unknown> | null {
  if (!isRecord(outcome) || outcome.isError !== false || !isRecord(outcome.result)) return null;
  const raw = isRecord(outcome.result.structuredContent) ? outcome.result.structuredContent : outcome.result;
  if (raw.isError === true) return null;
  if (raw !== outcome.result && isRecord(raw.structuredContent)) return raw.structuredContent;
  if (!Array.isArray(raw.content) || raw.content.length !== 1) return null;
  const [block] = raw.content;
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") return null;
  const data: unknown = JSON.parse(block.text);
  return isRecord(data) ? data : null;
}

export async function resolveLinearIssue(id: string, root: string, call: ReadOnlyMcpCall): Promise<GitIssue | null> {
  try {
    const policy = await readFile(join(root, "docs", "agents", "issue-tracker.md"), "utf8");
    const workspace = /^Expected workspace: `([^`]+)`,\s*`(https:\/\/linear\.app\/[a-z\d-]+)`\.?[ \t\r]*$/im.exec(policy);
    if (!workspace || !UUID.test(workspace[1]!) || [...policy.matchAll(/^Expected workspace:/gim)].length !== 1) return null;
    const workspaceId = workspace[1]!;
    const workspaceUrl = workspace[2]!;
    const teams = [...policy.matchAll(/^Team:.*$/gim)];
    const team = teams[0]?.[0].match(/^Team: ([a-z\d]+), ID `([^`]+)`\.?[ \t\r]*$/i);
    if (teams.length && (teams.length !== 1 || !team || !UUID.test(team[2]!) || !id.startsWith(`${team[1]!.toUpperCase()}-`))) return null;

    const signal = AbortSignal.timeout(7500);
    const connected = readResult(await call("mcp__linear__GetCurrentUser", { select: { organization: true } }, signal));
    const organization = isRecord(connected?.user) ? connected.user.organization : null;
    if (!isRecord(organization) || organization.id !== workspaceId || (organization.url !== workspaceUrl && organization.url !== `${workspaceUrl}/`)) return null;

    const found = readResult(await call("mcp__linear__RetrieveEntities", { entities: [{ type: "Issue", id }], selectByType: { Issue: { url: true, team: true } } }, signal));
    const record = Array.isArray(found?.entities) ? found.entities[0] : null;
    if (!isRecord(record) || typeof record.url !== "string" || (team && (!isRecord(record.team) || record.team.id !== team[2]))) return null;
    const issue = parseGitIssue(record.url);
    return issue?.label === id && issue.url.startsWith(`${workspaceUrl}/issue/`) ? issue : null;
  } catch {
    return null;
  }
}
