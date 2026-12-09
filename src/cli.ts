#!/usr/bin/env node
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { readFileSync } from "node:fs";
import { stdin } from "node:process";
import { fileURLToPath } from "node:url";
import { checkWorkspaces } from "./agents/core";
import { hookList, readHookSettings, upsertHook, writeHookSettings } from "./agents/settings";
import { handleClaudeHook, installClaudeHooks } from "./agents/claude";
import { lintWorkspace } from "./rules/lint";
import { findGitRepos, lintRepos, reposBelow } from "./scan";
import { renderReport, reportToJSON, visible } from "./rules/report";
import { createColorizer } from "./color";
import { getT, isLocale, locales, type MessageKey, type TFunction } from "./i18n";
import { detectSystemLang } from "./runtime";
import { APP_NAME, FEEDBACK_LINKS } from "./constants";
import { withGitChanges } from "./vfs/git-changes";

const packageJson = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
);
const VERSION: string = packageJson.version;

type HookSubcommand = "after-edit" | "stop" | "install";

type CliOptions = {
  command: "lint" | "cursor" | "claude" | "scan" | "manifesto" | "rules";
  hook?: HookSubcommand;
  cwd: string;
  verbose: boolean;
  lang?: string;
  color: boolean;
  help: boolean;
  /** File paths from lint-staged or similar tools. */
  filePaths?: string[];
  changed?: string | true;
  staged?: boolean;
  json?: boolean;
  scanDir?: string;
};

function detectLangArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--") break;
    if (argv[i] === "--lang" || argv[i] === "-l") {
      const code = argv[i + 1];
      return code === "auto" ? detectSystemLang() : code;
    }
  }
  return undefined;
}

function isHookSubcommand(value: string | undefined): value is HookSubcommand {
  return value === "after-edit" || value === "stop" || value === "install";
}

function parseArgs(argv: string[], t: TFunction): CliOptions {
  const opts: CliOptions = {
    command: "lint",
    cwd: process.cwd(),
    verbose: false,
    color: Boolean(process.stdout.isTTY) && process.env.NO_COLOR == null,
    help: false,
  };
  const filePaths: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a) continue;

    if (a === "--") {
      const rest = argv.slice(i + 1);
      if (opts.command === "scan" && rest.length) {
        if (opts.scanDir !== undefined || rest.length !== 1) throw new Error(t("cli.error.scanTarget"));
        opts.scanDir = rest[0];
      } else filePaths.push(...rest);
      break;
    } else if (opts.command === "scan" && !a.startsWith("-")) {
      if (opts.scanDir !== undefined) throw new Error(t("cli.error.scanTarget"));
      opts.scanDir = a;
    } else if (a === "cursor" || a === "claude") {
      opts.command = a;
      if (isHookSubcommand(argv[i + 1])) opts.hook = argv[++i] as HookSubcommand;
    } else if (a === "scan") {
      opts.command = "scan";
    } else if ((a === "manifesto" || a === "rules") && opts.command === "lint" && !filePaths.length) opts.command = a;
    else if (a === "--staged") opts.staged = true;
    else if (a === "--changed") opts.changed = true;
    else if (a.startsWith("--changed=")) opts.changed = a.slice("--changed=".length) || true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--verbose" || a === "-v") opts.verbose = true;
    else if (a === "--no-color") opts.color = false;
    else if (a === "--lang" || a === "-l") {
      const code = argv[++i];
      const supported = `${locales.join(" / ")} / auto`;
      if (!code) throw new Error(t("cli.error.missingLangValue", { supported }));
      if (code !== "auto" && !isLocale(code)) {
        throw new Error(t("cli.error.unsupportedLang", { code, supported }));
      }
      opts.lang = code;
    } else if (a.startsWith("-")) {
      throw new Error(t("cli.error.unknownArg", { arg: a }));
    } else {
      filePaths.push(a);
    }
  }

  if (filePaths.length > 0) opts.filePaths = filePaths;
  if ((opts.changed || opts.staged) && (opts.command !== "lint" || opts.filePaths || (opts.changed && opts.staged))) {
    throw new Error(t("cli.error.changedScope"));
  }
  return opts;
}

function printHelp(t: TFunction): void {
  const row = (command: string, key: MessageKey) => `  ${command.padEnd(22)}${t(key)}`;
  console.log([
    `${APP_NAME} ${VERSION} — ${t("cli.help.tagline")}`,
    "",
    t("cli.help.commands"),
    row("chous", "cli.help.lintCmdDesc"),
    row("chous scan [dir]", "cli.help.scanCmdDesc"),
    row("chous manifesto", "cli.help.manifestoCmdDesc"),
    row("chous rules", "cli.help.rulesCmdDesc"),
    row("chous --json", "cli.help.jsonHint"),
    row("chous cursor install", "cli.help.installCursorHookDesc"),
    row("chous claude install", "cli.help.installClaudeHookDesc"),
    "",
    t("cli.help.options"),
    row("-v, --verbose", "cli.help.verboseHint"),
    row("-l, --lang <code>", "cli.help.langHint"),
    row("--changed[=<ref>]", "cli.help.changedHint"),
    row("--staged", "cli.help.stagedHint"),
    row("--no-color", "cli.help.noColorHint"),
    row("-h, --help", "cli.help.helpHint"),
    "",
    t("report.feedback", FEEDBACK_LINKS),
  ].join("\n"));
}

/**
 * Runner embedded into agent hooks. bunx is faster, but only exists when Bun is installed.
 */
function getRunnerCommand(): "bunx" | "npx" {
  try {
    const bun = (globalThis as { Bun?: { which?: (cmd: string) => string | null } }).Bun;
    if (typeof bun?.which === "function" && bun.which("bun")) return "bunx";
  } catch {
    // Fall back to npx.
  }
  return "npx";
}

type CursorHook = { command?: string };

function installCursorHook(cwd: string): { code: number; installed: boolean } {
  const cursorDir = resolve(cwd, ".cursor");
  const hooksJsonPath = resolve(cursorDir, "hooks.json");
  const runner = getRunnerCommand();
  const existing = readHookSettings(hooksJsonPath);
  if (!existing) return { code: 1, installed: false };
  const hooks = { ...(existing.hooks as Record<string, CursorHook[]> | undefined) };
  if (!hookList(hooks.afterFileEdit) || !hookList(hooks.stop)) return { code: 1, installed: false };
  const upsert = (list: CursorHook[], sub: string) => {
    const suffix = ` ${APP_NAME} cursor ${sub} -l auto`;
    const previous = (runner === "npx" ? "bunx" : "npx") + suffix;
    return upsertHook(list, { command: runner + suffix }, previous);
  };
  const afterEdit = hooks.afterFileEdit ?? [];
  const stop = hooks.stop ?? [];
  hooks.afterFileEdit = upsert(afterEdit, "after-edit");
  hooks.stop = upsert(stop, "stop");
  if (hooks.afterFileEdit === afterEdit && hooks.stop === stop) return { code: 0, installed: false };

  try {
    writeHookSettings(hooksJsonPath, { ...existing, version: existing.version ?? 1, hooks });
    return { code: 0, installed: true };
  } catch {
    return { code: 1, installed: false };
  }
}

async function readStdin(): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let data = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk) => (data += chunk));
    stdin.on("end", () => resolvePromise(data));
    stdin.on("error", reject);
  });
}

type CursorHookData = {
  workspace_roots?: string[];
  file_path?: string;
  edits?: unknown[];
  /** Number of auto-followups already sent in this conversation. */
  loop_count?: number;
};

const CURSOR_MAX_FOLLOWUPS = 5;

async function handleCursorHook(subcommand: "after-edit" | "stop", opts: CliOptions, lang: string): Promise<void> {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    const hook = JSON.parse(raw) as CursorHookData;
    // afterFileEdit has no output channel in Cursor; only stop can talk back.
    if (subcommand === "after-edit") return;

    const checked = await checkWorkspaces({ workspaceRoots: hook.workspace_roots ?? [opts.cwd], lang });
    if (checked.issues.length > 0 && (hook.loop_count ?? 0) < CURSOR_MAX_FOLLOWUPS) {
      console.log(JSON.stringify({ followup_message: checked.summary }));
    }
  } catch (err) {
    // Never break the editor's workflow.
    if (opts.verbose) console.error(visible(err instanceof Error ? err.message : String(err)));
  }
}

/** Directories touched by the given files, so lint-staged runs only scan what changed. */
function relevantDirsFor(cwd: string, filePaths: string[], topLevelOnly = false): Set<string> | undefined {
  const dirs = new Set<string>(["."]);
  for (const filePath of filePaths) {
    const rel = relative(cwd, resolve(cwd, filePath));
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) continue;
    // A root ignore file or attributes file can change which files are checked anywhere in the repo.
    if (rel === ".gitattributes" || rel === ".gitignore") return undefined;
    const parts = rel.split(sep).filter(Boolean);
    // The scoped walker recursively reads each selected directory. For Git's
    // path list, one scope per top-level entry covers every selected descendant.
    const depth = topLevelOnly ? Math.min(1, parts.length) : parts.length;
    for (let i = 1; i <= depth; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

async function lintSelection(opts: CliOptions, t: TFunction) {
  if (opts.changed || opts.staged) {
    const mode = opts.staged ? "staged" : "changed";
    const ref = typeof opts.changed === "string" ? opts.changed : undefined;
    return withGitChanges(opts.cwd, mode, ref, t, async (root, paths, contentsRoot, gitIndex) => {
      if (!paths.length) return { root, tastes: [], issues: [], fileCount: 0, duration: 0 };
      const relevantDirs = relevantDirsFor(contentsRoot, paths, true);
      const result = await lintWorkspace({ root: contentsRoot, relevantDirs, gitIndex, gitRoot: root });
      return { ...result, root };
    });
  }
  const relevantDirs = opts.filePaths?.length ? relevantDirsFor(opts.cwd, opts.filePaths) : undefined;
  // A folder of repositories: each is checked as git sees it, with its own index and ignore rules.
  const below = opts.filePaths?.length ? undefined : opts.command === "scan" ? findGitRepos(opts.cwd).filter((r) => r !== resolve(opts.cwd)) : reposBelow(opts.cwd);
  return below?.length ? lintRepos(opts.cwd, below) : lintWorkspace({ root: opts.cwd, relevantDirs });
}

async function runLint(opts: CliOptions, t: TFunction): Promise<number> {
  const result = await lintSelection(opts, t);

  if (opts.json) {
    console.log(JSON.stringify(reportToJSON(result, t, VERSION), null, 2));
    return result.issues.some((i) => i.verdict === "smell") ? 1 : 0;
  }

  console.log(
    renderReport(result, {
      verbose: opts.verbose,
      color: createColorizer({ enabled: opts.color }),
      t,
      version: VERSION,
      // A terminal reports its width; a pipe or a pseudo-terminal of size 0 does not.
      width: process.stdout.columns || Number(process.env.COLUMNS) || 100,
    }) + "\n",
  );

  // Smells fail; things to review never do.
  return result.issues.some((i) => i.verdict === "smell") ? 1 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const preLang = detectLangArg(argv) ?? detectSystemLang();
  const { t } = getT(preLang);
  const opts = parseArgs(argv, t);
  const lang = opts.lang === "auto" ? detectSystemLang() : (opts.lang ?? preLang);

  if (opts.help) {
    printHelp(t);
    return;
  }

  if (opts.command === "cursor" && opts.hook) {
    if (opts.hook === "install") {
      const result = installCursorHook(opts.cwd);
      if (result.installed) console.log(t("cli.install.cursorHooksInstalled"));
      if (result.code === 0) console.log(t("cli.install.credit"));
      else console.error(t("cli.error.hookSettings", { path: ".cursor/hooks.json" }));
      process.exitCode = result.code;
      return;
    }
    await handleCursorHook(opts.hook, opts, lang);
    return;
  }

  if (opts.command === "claude" && opts.hook) {
    if (opts.hook === "install") {
      const result = installClaudeHooks(opts.cwd, getRunnerCommand());
      if (result.installed) console.log(t("cli.install.claudeHooksInstalled"));
      if (result.code === 0) console.log(t("cli.install.credit"));
      else console.error(t("cli.error.hookSettings", { path: ".claude/settings.json" }));
      process.exitCode = result.code;
      return;
    }
    try {
      const output = await handleClaudeHook({ subcommand: opts.hook, stdin: await readStdin(), cwd: opts.cwd, lang });
      if (output) console.log(output);
    } catch (err) {
      if (opts.verbose) console.error(visible(err instanceof Error ? err.message : String(err)));
    }
    return;
  }

  if (opts.command === "manifesto" || opts.command === "rules") {
    // docs/ sits next to dist/ in the package and next to src/ in the repository.
    const file = opts.command + (lang.startsWith("zh") ? ".zh.md" : ".md");
    process.stdout.write(readFileSync(new URL(`../docs/${file}`, import.meta.url), "utf8"));
    return;
  }

  if (opts.command === "scan") {
    // The same report as a plain run, repository by repository: --json keeps every fact (details, key, sources).
    process.exitCode = await runLint({ ...opts, cwd: resolve(opts.cwd, opts.scanDir ?? ".") }, getT(lang).t);
    return;
  }

  process.exitCode = await runLint(opts, t);
}

main().catch((err) => {
  console.error(visible(err instanceof Error ? err.message : String(err)));
  process.exitCode = 2;
});
