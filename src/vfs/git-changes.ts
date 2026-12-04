import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, sep } from "node:path";
import type { TFunction } from "../i18n";
import { visible } from "../rules/report";
import { readBytes } from "../fsutil";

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

/** Select paths from Git and, for staged scans, read a private copy of the index. */
export async function withGitChanges<T>(cwd: string, mode: "changed" | "staged", ref: string | undefined, t: TFunction,
  scan: (root: string, paths: string[], contentsRoot: string) => Promise<T>): Promise<T> {
  const executable = gitExecutable();
  if (!executable) throw new Error(t("cli.error.gitNotFound"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  // GIT_CONFIG affects `git config` only. Read the same config that diff will use.
  for (const key of Object.keys(env)) if (key.toUpperCase() === "GIT_CONFIG") delete env[key];
  const git = (args: string[], input?: string) => {
    const result = spawnSync(executable, ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
      cwd, env, timeout: 60_000, windowsHide: true,
      encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw new Error(t("cli.error.gitChanges", { detail: visible(result.error.message) }));
    return result;
  };
  const requireGit = (args: string[], allowedStatus = 0, input?: string) => {
    const result = git(args, input);
    if (result.status !== 0 && result.status !== allowedStatus) {
      throw new Error(t("cli.error.gitChanges", { detail: visible(result.stderr.trim() || args[0]!) }));
    }
    return result.stdout;
  };

  const root = requireGit(["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
  let base: string | undefined;
  if (mode === "changed") {
    if (ref !== undefined) {
      base = requireGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
    } else {
      for (const branch of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) {
        const result = git(["merge-base", "HEAD", branch]);
        if (result.status === 0) {
          base = result.stdout.trim();
          break;
        }
      }
      if (!base) throw new Error(t("cli.error.changedBase"));
    }
  }

  // Even a name-only diff can run a clean filter while comparing worktree contents.
  const filters = requireGit(["config", "--includes", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"], 1)
    .split("\0").filter(Boolean);
  // `git -c` splits at the first equals sign. Fail before diff if a key cannot be overridden.
  if (filters.some((key) => /[=�]/.test(key))) throw new Error(t("cli.error.gitFilterKey"));
  const overrides = filters.flatMap((key) => ["-c", `${key}=${key.endsWith(".required") ? "false" : ""}`]);
  const safePaths = (paths: string[]) => [...new Set(paths.filter((path) => {
    if (!path || path.startsWith("/") || path.split("/").includes("..")) return false;
    return sep !== "\\" || !/[\\:]|[. ](?:\/|$)/.test(path);
  }))];
  const diff = (revision: string[]) => requireGit([
    ...overrides, "diff", "--name-only", "-z", "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=all", "--diff-filter=AMT", ...revision, "--", ".",
  ]);
  if (base !== undefined) {
    const changed = diff([base]);
    const untracked = requireGit(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."]);
    // Both lists are relative to Git's root, even if cwd uses a Windows short name or junction.
    return scan(root, safePaths((changed + untracked).split("\0")), root);
  }

  const indexPath = requireGit(["rev-parse", "--path-format=absolute", "--git-path", "index"]).replace(/\r?\n$/, "");
  const limit = 256 * 1024 * 1024;
  const index = readBytes(indexPath, limit + 1);
  if (!index.length && !statSync(indexPath, { throwIfNoEntry: false })) return scan(root, [], root);
  if (!index.length || index.length > limit) throw new Error(t("cli.error.stagedIndex"));
  const scratch = mkdtempSync(join(tmpdir(), "chous-staged-"));
  try {
    env.GIT_INDEX_FILE = join(scratch, "index");
    writeFileSync(env.GIT_INDEX_FILE, index);
    if (requireGit(["-C", root, "ls-files", "--unmerged", "-z"])) throw new Error(t("cli.error.stagedIndex"));
    const paths = safePaths(diff(["--cached"]).split("\0"));
    if (!paths.length) return await scan(root, [], root);
    const checkout = join(scratch, "files");
    mkdirSync(checkout);
    const prefix = checkout.split(sep).join("/") + "/";
    // Export only regular index entries. A staged symlink must not lead the scanner outside the snapshot.
    const entries = requireGit(["-C", root, "ls-files", "--stage", "-z"]).split("\0");
    const files = safePaths(entries.filter((entry) => /^100(?:644|755) /.test(entry)).map((entry) => entry.slice(entry.indexOf("\t") + 1)));
    if (files.length) {
      requireGit(["-C", root, ...overrides, "checkout-index", "--ignore-skip-worktree-bits", `--prefix=${prefix}`, "-z", "--stdin"], 0, files.join("\0") + "\0");
    }
    return await scan(root, paths, checkout);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
