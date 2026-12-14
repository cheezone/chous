#!/usr/bin/env node
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { lintWorkspace } from "./rules/lint";
import { newIssues } from "./rules/new-issues";
import { findGitRepos, lintRepos, reposBelow } from "./scan";
import { renderReport, reportToJSON, visible } from "./rules/report";
import { createColorizer } from "./color";
import { getT, isLocale, locales, type MessageKey, type TFunction } from "./i18n";
import { detectSystemLang } from "./runtime";
import { APP_NAME, FEEDBACK_LINKS } from "./constants";
import { withGitChanges } from "./vfs/git-changes";
import { captureScanErrors } from "./scan-errors";

const packageJson = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"),
);
const VERSION: string = packageJson.version;


type CliOptions = {
  command: "lint" | "scan" | "manifesto" | "rules";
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
    } else if ((a === "cursor" || a === "claude") && ["after-edit", "stop", "install"].includes(argv[i + 1] ?? "")) {
      throw new Error(t("cli.error.removedHook"));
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

/** Directories touched by the given files, so lint-staged runs only scan what changed. */
function relevantDirsFor(cwd: string, filePaths: string[]): Set<string> | undefined {
  const dirs = new Set<string>(["."]);
  for (const filePath of filePaths) {
    const rel = relative(cwd, resolve(cwd, filePath));
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) continue;
    // A root ignore file or attributes file can change which files are checked anywhere in the repo.
    if (rel === ".gitattributes" || rel === ".gitignore") return undefined;
    const parts = rel.split(sep).filter(Boolean);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

async function lintSelection(opts: CliOptions, t: TFunction) {
  if (opts.changed || opts.staged) {
    const mode = opts.staged ? "staged" : "changed";
    const ref = typeof opts.changed === "string" ? opts.changed : undefined;
    const start = performance.now();
    return withGitChanges(opts.cwd, mode, ref, t, async ({ gitRoot, paths, current, baseline, relevantDirs, workspaceBoundary }) => {
      if (!paths.length) return { root: gitRoot, tastes: [], issues: [], fileCount: 0, duration: 0 };
      const context = { gitRoot, relevantDirs, workspaceBoundary, today: new Date().toISOString().slice(0, 10) };
      const result = await lintWorkspace({ ...context, ...current });
      if (result.issues.length && baseline) {
        const before = await lintWorkspace({ ...context, ...await baseline() });
        result.issues = newIssues(before, result);
      }
      return { ...result, root: gitRoot, duration: Math.round(performance.now() - start) };
    });
  }
  const relevantDirs = opts.filePaths?.length ? relevantDirsFor(opts.cwd, opts.filePaths) : undefined;
  // A folder of repositories: each is checked as git sees it, with its own index and ignore rules.
  const below = opts.filePaths?.length ? undefined : opts.command === "scan" ? findGitRepos(opts.cwd).filter((r) => r !== resolve(opts.cwd)) : reposBelow(opts.cwd);
  return below?.length ? lintRepos(opts.cwd, below) : lintWorkspace({ root: opts.cwd, relevantDirs });
}

async function runLint(opts: CliOptions, t: TFunction): Promise<number> {
  const { result, scanErrors } = await captureScanErrors(() => lintSelection(opts, t));
  const exitCode = scanErrors.length ? 2 : result.issues.some((i) => i.verdict === "smell") ? 1 : 0;

  if (opts.json) {
    const report = reportToJSON(result, t, VERSION);
    console.log(JSON.stringify(scanErrors.length ? { ...report, incomplete: true, scanErrors } : report, null, 2));
    return exitCode;
  }

  for (const error of scanErrors) console.error(visible(t("cli.error.incomplete", error)));
  console.log(
    renderReport(result, {
      verbose: opts.verbose,
      color: createColorizer({ enabled: opts.color }),
      t,
      version: VERSION,
      incomplete: scanErrors.length > 0,
      incremental: Boolean(opts.changed || opts.staged),
      // A terminal reports its width; a pipe or a pseudo-terminal of size 0 does not.
      width: process.stdout.columns || Number(process.env.COLUMNS) || 100,
    }) + "\n",
  );

  return exitCode;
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
