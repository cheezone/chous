import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { TFunction } from "../i18n";
import { visible } from "../rules/report";
import { readBytes } from "../fsutil";
import { gitExecutable } from "./git-executable";
import { isEmptyGitBlob, type Tracked } from "./git-index";

type IndexFile = { path: string; oid: string };

/** Checkout conversions do not run when Git serves the stored blob bytes. */
async function exportBlobs(executable: string, cwd: string, env: NodeJS.ProcessEnv, checkout: string, files: IndexFile[]) {
  const git = spawn(executable, ["--no-optional-locks", "--no-replace-objects", "cat-file", "--batch"], {
    cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<number | null>((resolve) => git.once("close", resolve));
  git.on("error", () => {});
  git.stdin.on("error", () => {});
  const timeout = setTimeout(() => git.kill(), 60_000);
  git.stdin.end(files.map(({ oid }) => oid + "\n").join(""));
  const chunks = git.stdout[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const next = async (): Promise<Buffer> => {
    const chunk = await chunks.next();
    if (chunk.done) throw new Error("Incomplete Git blob output");
    return chunk.value as Buffer;
  };
  const consume = (length: number): Buffer => {
    const bytes = pending.subarray(0, length);
    pending = pending.subarray(bytes.length);
    return bytes;
  };
  try {
    const made = new Set<string>([checkout]);
    for (const { path, oid } of files) {
      let end = pending.indexOf(10);
      while (end < 0) {
        if (pending.length > 128) throw new Error("Invalid Git blob header");
        const chunk = await next();
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        end = pending.indexOf(10);
      }
      const [actual, kind, size] = consume(end + 1).toString("ascii").trimEnd().split(" ");
      const length = Number(size);
      if (actual !== oid || kind !== "blob" || !Number.isSafeInteger(length) || length < 0) throw new Error("Invalid Git blob");
      const file = join(checkout, path);
      const parent = dirname(file);
      if (!made.has(parent)) {
        mkdirSync(parent, { recursive: true });
        made.add(parent);
      }
      const fd = openSync(file, "wx");
      try {
        let remaining = length;
        while (remaining > 0) {
          if (!pending.length) pending = await next();
          const bytes = consume(remaining);
          for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
          remaining -= bytes.length;
        }
      } finally {
        closeSync(fd);
      }
      if (!pending.length) pending = await next();
      if (consume(1)[0] !== 10) throw new Error("Missing Git blob delimiter");
    }
    if (pending.length || !(await chunks.next()).done || await closed !== 0) throw new Error("Invalid Git blob output");
  } finally {
    clearTimeout(timeout);
    git.kill();
    await closed;
  }
}

/** Select paths from Git and, for staged scans, read a private copy of the index. */
export async function withGitChanges<T>(cwd: string, mode: "changed" | "staged", ref: string | undefined, t: TFunction,
  scan: (root: string, paths: string[], contentsRoot: string, gitIndex?: Tracked) => Promise<T>): Promise<T> {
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
  const safePath = (path: string): boolean => {
    const parts = path.split("/");
    if (parts.some((name) => !name || name === "." || name === ".." || name.toLowerCase() === ".git")) return false;
    return sep !== "\\" || !parts.some((name) =>
      // oxlint-disable-next-line eslint/no-control-regex -- Windows rejects control characters in filenames.
      /[\\:<>"|?*\u0000-\u001f]|[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[ .]|$)/i.test(name));
  };
  const safePaths = (paths: string[]) => [...new Set(paths.filter(safePath))];
  const diff = (revision: string[]) => requireGit([
    ...overrides, "diff", "--name-only", "-z", "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--ignore-submodules=all", "--diff-filter=AMDT", ...revision, "--", ".",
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
    const gitIndex: Tracked = { files: new Set(), links: new Set(), gitlinks: new Set(), longPaths: [] };
    const files: IndexFile[] = [];
    for (const entry of requireGit(["-C", root, "ls-files", "--stage", "-z"]).split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const [mode, oid, stage] = entry.slice(0, tab).split(" ");
      const path = entry.slice(tab + 1);
      if (stage !== "0") throw new Error(t("cli.error.stagedIndex"));
      if (!oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || !safePath(path)) continue;
      if (mode === "160000") gitIndex.gitlinks.add(path);
      if (mode !== "100644" && mode !== "100755") continue;
      files.push({ path, oid });
    }
    const paths = safePaths(diff(["--cached", "--ita-invisible-in-index"]).split("\0"));
    if (!paths.length) return await scan(root, [], root);
    const checkout = join(scratch, "files");
    mkdirSync(checkout);
    const intent = new Set<string>();
    // An intent-to-add entry has the same blob ID as a truly staged empty file.
    // Compare Git's two views of cached additions only when that distinction matters.
    if (files.some(({ oid }) => isEmptyGitBlob(oid))) {
      const additions = (visibility: string) => requireGit(["-C", root, "diff", "--cached", visibility, "--name-only", "-z",
        "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--diff-filter=A", "--", "."]).split("\0");
      const staged = new Set(additions("--ita-invisible-in-index"));
      for (const path of additions("--ita-visible-in-index")) if (!staged.has(path)) intent.add(path);
    }
    const stagedFiles = files.filter(({ path }) => !intent.has(path));
    for (const { path, oid } of stagedFiles) {
      gitIndex.files.add(path);
      if (isEmptyGitBlob(oid)) (gitIndex.emptyFiles ??= new Set()).add(path);
      if (path.length >= 260) gitIndex.longPaths.push(path);
    }
    try {
      if (stagedFiles.length) await exportBlobs(executable, root, env, checkout, stagedFiles);
    } catch (error) {
      const detail = visible(error instanceof Error ? error.message : String(error));
      throw new Error(t("cli.error.gitChanges", { detail }));
    }
    return await scan(root, paths, checkout, gitIndex);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
