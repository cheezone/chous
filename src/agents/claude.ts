import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { APP_NAME } from "../constants";
import { checkWorkspaces } from "./core";
import { hookList, readHookSettings, upsertHook } from "./settings";

export type ClaudeHookSubcommand = "after-edit" | "stop" | "install";

type ClaudeHookCommand = { type?: string; command?: string; args?: string[] };
type ClaudeHookGroup = { matcher?: string; hooks?: ClaudeHookCommand[] };
type ClaudeSettings = {
  hooks?: Record<string, ClaudeHookGroup[] | undefined>;
  [key: string]: unknown;
};

const POST_TOOL_MATCHER = "Write|Edit|MultiEdit";

/**
 * Merge chous hooks into `.claude/settings.json` without dropping existing hooks.
 * Running it again updates the command in place instead of appending a duplicate.
 */
export function installClaudeHooks(cwd: string, runner: "bunx" | "npx"): { code: number; installed: boolean } {
  const claudeDir = resolve(cwd, ".claude");
  const settingsPath = resolve(claudeDir, "settings.json");
  const settings = readHookSettings(settingsPath) as ClaudeSettings | undefined;
  if (!settings) return { code: 1, installed: false };
  const hooks = { ...settings.hooks };
  for (const groups of [hooks.PostToolUse, hooks.Stop]) {
    if (!hookList(groups) || groups?.some((group) => !Array.isArray(group.hooks) || !hookList(group.hooks))) {
      return { code: 1, installed: false };
    }
  }
  const postTool = hooks.PostToolUse ?? [];
  const stop = hooks.Stop ?? [];
  hooks.PostToolUse = upsertGroup(postTool, POST_TOOL_MATCHER, runner, "after-edit");
  hooks.Stop = upsertGroup(stop, undefined, runner, "stop");
  if (hooks.PostToolUse === postTool && hooks.Stop === stop) return { code: 0, installed: false };

  try {
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ ...settings, hooks }, null, 2) + "\n", "utf8");
    return { code: 0, installed: true };
  } catch {
    return { code: 1, installed: false };
  }
}

function upsertGroup(
  groups: ClaudeHookGroup[],
  matcher: string | undefined,
  runner: "bunx" | "npx",
  subcommand: string,
): ClaudeHookGroup[] {
  const suffix = ` ${APP_NAME} claude ${subcommand} -l auto`;
  const command = { type: "command", command: runner + suffix };
  const previous = (runner === "npx" ? "bunx" : "npx") + suffix;
  const candidates = groups.filter((group) => matcher ? group.matcher === matcher : !group.matcher || group.matcher === "*");
  if (candidates.some((g) => g.hooks?.some((hook) => hook.command === command.command))) return groups;
  const group = candidates.find((g) => g.hooks?.some((hook) => hook.command === previous)) ?? candidates[0];
  if (!group) return [...groups, { ...(matcher && { matcher }), hooks: [command] }];
  return groups.map((g) => g === group ? { ...g, hooks: upsertHook(g.hooks ?? [], command, previous) } : g);
}

export async function handleClaudeHook(opts: {
  subcommand: "after-edit" | "stop";
  stdin: string;
  cwd: string;
  lang: string;
}): Promise<string | null> {
  if (!opts.stdin.trim()) return null;
  const hook = JSON.parse(opts.stdin) as {
    cwd?: string;
    workspace_roots?: string[];
    stop_hook_active?: boolean;
    tool_input?: { file_path?: string };
  };
  if (opts.subcommand === "stop" && hook.stop_hook_active) return null;

  const roots = hook.workspace_roots?.length
    ? hook.workspace_roots
    : [hook.cwd || opts.cwd];
  const editedFile = opts.subcommand === "after-edit" ? hook.tool_input?.file_path : undefined;
  const result = await checkWorkspaces({
    workspaceRoots: roots,
    lang: opts.lang,
    editedFile,
  });
  if (result.issues.length === 0) return null;

  if (opts.subcommand === "after-edit") {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: result.summary,
      },
    });
  }
  return JSON.stringify({ decision: "block", reason: result.summary });
}
