import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, sep } from "node:path";
import type { TFunction } from "../i18n";
import { visible } from "../rules/report";

/** Windows can search cwd before PATH. A repository can contain a git.exe. */
function gitExecutable(): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, process.platform === "win32" ? "git.exe" : "git");
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Try the next PATH entry.
    }
  }
}

/** Select paths from Git, then let the ordinary scoped scan read the working tree. */
export function gitChanges(cwd: string, ref: string | true, t: TFunction) {
  const executable = gitExecutable();
  if (!executable) throw new Error(t("cli.error.gitNotFound"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  // GIT_CONFIG affects `git config` only. Read the same config that diff will use.
  for (const key of Object.keys(env)) if (key.toUpperCase() === "GIT_CONFIG") delete env[key];
  const git = (args: string[]) => {
    const result = spawnSync(executable, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd, env, timeout: 60_000, windowsHide: true,
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw new Error(t("cli.error.gitChanges", { detail: visible(result.error.message) }));
    return result;
  };
  const requireGit = (args: string[], allowedStatus = 0) => {
    const result = git(args);
    if (result.status !== 0 && result.status !== allowedStatus) {
      throw new Error(t("cli.error.gitChanges", { detail: visible(result.stderr.trim() || args[0]!) }));
    }
    return result.stdout;
  };

  const root = requireGit(["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  const base = ref === true ? git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).stdout.trim() : ref;
  if (!base) throw new Error(t("cli.error.changedBase"));
  const commit = requireGit(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim();
  const common = git(["merge-base", "HEAD", commit]);
  if (common.status !== 0) throw new Error(t("cli.error.changedMergeBase", { ref: visible(base) }));

  // Even a name-only diff can run a clean filter while comparing worktree contents.
  const filters = requireGit(["config", "--includes", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], 1)
    .split("\0").filter(Boolean);
  // `git -c` splits at the first equals sign. Fail before diff if a key cannot be overridden.
  if (filters.some((key) => /[=�]/.test(key))) throw new Error(t("cli.error.gitFilterKey"));
  const overrides = filters.flatMap((key) => ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`]);
  const changed = requireGit([
    ...overrides, "diff", "--name-only", "-z", "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=dirty", common.stdout.trim(), "--", ".",
  ]);
  const untracked = requireGit(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."]);
  // Both lists are relative to Git's root, even if cwd uses a Windows short name or junction.
  const paths = (changed + untracked).split("\0").filter((path) => {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) return false;
    return sep !== "\\" || !/[\\:]|[. ](?:\/|$)/.test(path);
  });
  return { root, paths: [...new Set(paths)] };
}
