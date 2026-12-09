import { isAbsolute, relative, resolve, sep } from "node:path";
import { getT, type TFunction } from "../i18n";
import { lintWorkspace } from "../rules/lint";
import { detailItems, formatIssueMessage, visible } from "../rules/report";

export type AgentIssue = {
  root: string;
  displayPath: string;
  message: string;
  verdict: "smell" | "review";
  reason?: string;
  /** What the finding lists (files, directories, copies), one line each. */
  items?: string[];
};

export type AgentCheckResult = {
  issues: AgentIssue[];
  summary: string;
};

const SUMMARY_ISSUE_LIMIT = 40;
/** Items listed under one finding for an agent; the rest are in `chous --json`. */
const SUMMARY_ITEM_LIMIT = 50;

/**
 * Resolve a hook-provided path. Claude Code and Cursor on Windows both pass
 * absolute paths such as `C:\repo\file.ts`, which a slash-prefix check misses.
 */
export function resolveEditedFile(filePath: string, root: string): string {
  return isAbsolute(filePath) ? filePath : resolve(root, filePath);
}

function editedPathIn(root: string, absolutePath: string): string | undefined {
  const rel = relative(root, absolutePath);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

export async function checkWorkspaces(opts: {
  workspaceRoots: string[];
  lang: string;
  editedFile?: string;
}): Promise<AgentCheckResult> {
  const { t } = getT(opts.lang);
  const issues: AgentIssue[] = [];
  const editedFile = opts.editedFile && opts.workspaceRoots.length
    ? resolveEditedFile(opts.editedFile, opts.workspaceRoots[0]!)
    : undefined;

  for (const root of opts.workspaceRoots) {
    const edited = editedFile !== undefined ? editedPathIn(root, editedFile) : undefined;
    if (editedFile !== undefined && edited === undefined) continue;
    const topLevel = edited?.split("/", 1)[0];
    const relevantDirs = topLevel && topLevel !== ".gitignore" && topLevel !== ".gitattributes"
      ? new Set([".", topLevel])
      : undefined;
    const result = await lintWorkspace({ root, relevantDirs });
    for (const issue of result.issues) {
      issues.push({
        root,
        displayPath: issue.displayPath,
        message: formatIssueMessage(t, issue.message),
        verdict: issue.verdict,
        reason: issue.reason && t(issue.reason),
        items: agentItems(t, issue),
      });
    }
  }

  return { issues, summary: formatAgentSummary(opts.lang, issues, opts.workspaceRoots.length > 1) };
}

/**
 * Every place behind a finding, one per entry. A person reads `dist/  3 files`;
 * an agent gets the three files, since it is the one who will act on each.
 */
function agentItems(t: TFunction, issue: Parameters<typeof detailItems>[1]): string[] {
  const rows = detailItems(t, issue);
  if (rows.length) return rows.flatMap((it) => [`${it.text}${it.note ? ` (${it.note})` : ""}`, ...(it.children ?? []).map((c) => `  ${c}`)]);
  const files = issue.details?.files;
  return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
}

// The summary is read line by line: a name with a newline in it must not become two lines.
// JSON keeps names as they are.
function formatIssueBlock(t: TFunction, issues: AgentIssue[], showRoot: boolean): string[] {
  const lines: string[] = [];
  for (const issue of issues) {
    const location = showRoot ? `${issue.root}${sep}${issue.displayPath}` : issue.displayPath;
    lines.push(`- ${visible(location)}: ${visible(issue.message)}`);
    if (issue.reason) lines.push(`  ${t("agent.reason", { reason: issue.reason })}`);
    const items = issue.items ?? [];
    for (const item of items.slice(0, SUMMARY_ITEM_LIMIT)) lines.push(`  - ${visible(item)}`);
    if (items.length > SUMMARY_ITEM_LIMIT) lines.push(`  - ${t("report.more", { count: items.length - SUMMARY_ITEM_LIMIT })}`);
  }
  return lines;
}

export function formatAgentSummary(lang: string, issues: AgentIssue[], showRoot = false): string {
  const { t } = getT(lang);
  const lines = [t("agent.intro"), ""];
  const limited = issues.slice(0, SUMMARY_ISSUE_LIMIT);
  const smells = limited.filter((i) => i.verdict === "smell");
  const reviews = limited.filter((i) => i.verdict === "review");

  if (smells.length) lines.push(t("agent.smells"), ...formatIssueBlock(t, smells, showRoot), "");
  if (reviews.length) lines.push(t("agent.review"), ...formatIssueBlock(t, reviews, showRoot), "");
  if (issues.length > SUMMARY_ISSUE_LIMIT) lines.push(`- ${t("report.more", { count: issues.length - SUMMARY_ISSUE_LIMIT })}`, "");
  lines.push(t("agent.fix"));
  return lines.join("\n");
}
