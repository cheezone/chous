import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { TFunction } from "../i18n";
import { visible } from "../rules/report";
import { READ_LIMIT, readBytes } from "../fsutil";
import { gitExecutable } from "./git-executable";
import { indexedConflictMarkers, isEmptyGitBlob, type StagedBlob, type Tracked } from "./git-index";
import { ancestorDirs, inScanScope, looksLikeMonorepo, PROJECT_CONTEXT_FILES } from "./snapshot";
import { ARTIFACT_DIRS, BUNDLER_CONFIG, INSTALLERS } from "../taste/hygiene";

type IndexFile = { path: string; oid: string };
type ConflictCandidates = { changed?: ReadonlySet<string>; candidates: Set<string> };
const CONFLICT_START = Buffer.from("<<<<<<<");

/** Root configuration supplies context; a subdirectory still bounds the selected tree. */
function gitScanScope(paths: string[], subdir: string): Set<string> | undefined {
  const scope = new Set(["."]);
  for (const path of paths) {
    if (!subdir && (path === ".gitignore" || path === ".gitattributes")) return undefined;
    const slash = subdir ? path.lastIndexOf("/") : path.indexOf("/");
    if (slash >= 0) scope.add(path.slice(0, slash));
    else {
      // A new build declaration can make an existing output directory reportable.
      for (const { dir, when, unless, built } of ARTIFACT_DIRS) {
        if (when?.includes(path) || unless?.includes(path) || (built && BUNDLER_CONFIG.test(path))) scope.add(dir);
      }
    }
  }
  return scope;
}

const readLimit = (name: string) => ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json"].includes(name)
  ? 128 * 1024 * 1024 : READ_LIMIT;

/** Checkout conversions do not run when Git serves the stored blob bytes. */
async function exportBlobs(executable: string, cwd: string, env: NodeJS.ProcessEnv, checkout: string, files: IndexFile[], blobs: Map<string, StagedBlob>, conflicts?: ConflictCandidates) {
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
      const limit = readLimit(basename(path));
      let lookForConflict = Boolean(conflicts && (!conflicts.changed || conflicts.changed.has(path)) && length <= READ_LIMIT);
      let previous: Buffer | undefined;
      const tail = length > limit && INSTALLERS.some((installer) => installer.trailer && installer.ext.test(path))
        ? Buffer.alloc(Math.min(512, length)) : undefined;
      const parent = dirname(file);
      if (!made.has(parent)) {
        mkdirSync(parent, { recursive: true });
        made.add(parent);
      }
      const fd = openSync(file, "wx");
      try {
        let remaining = length;
        let stored = 0;
        while (remaining > 0) {
          if (!pending.length) pending = await next();
          const bytes = consume(remaining);
          // A block cannot open without this token. Git still interprets candidates.
          if (lookForConflict) {
            const boundary = previous && Buffer.concat([previous, bytes.subarray(0, CONFLICT_START.length - 1)]);
            if (bytes.includes(CONFLICT_START) || boundary?.includes(CONFLICT_START)) {
              conflicts!.candidates.add(path);
              lookForConflict = false;
            } else {
              previous = bytes.at(-1) === CONFLICT_START[0]
                ? (bytes.length < CONFLICT_START.length && boundary ? boundary : bytes).subarray(1 - CONFLICT_START.length)
                : undefined;
            }
          }
          const prefix = Math.min(bytes.length, limit - stored);
          for (let written = 0; written < prefix;) written += writeSync(fd, bytes, written, prefix - written);
          stored += prefix;
          if (tail && remaining - bytes.length < tail.length) {
            const offset = Math.max(0, remaining - tail.length);
            bytes.copy(tail, Math.max(0, tail.length - remaining), offset);
          }
          remaining -= bytes.length;
        }
      } finally {
        closeSync(fd);
      }
      if (!pending.length) pending = await next();
      if (consume(1)[0] !== 10) throw new Error("Missing Git blob delimiter");
      blobs.set(path, { oid, size: length, tail });
    }
    if (pending.length || !(await chunks.next()).done || await closed !== 0) throw new Error("Invalid Git blob output");
  } finally {
    clearTimeout(timeout);
    git.kill();
    await closed;
  }
}

type Contents = { root: string; gitIndex?: Tracked };
type GitChanges = {
  gitRoot: string;
  paths: string[];
  relevantDirs?: Set<string>;
  workspaceBoundary: string;
  current: Contents;
  /** No need to export history when the current scan is clean. */
  baseline?: () => Promise<Contents>;
};

/** Use the same selection and context on both sides. Never check out a commit over the working tree. */
export async function withGitChanges<T>(cwd: string, mode: "changed" | "staged", ref: string | undefined, t: TFunction,
  scan: (changes: GitChanges) => Promise<T>): Promise<T> {
  const executable = gitExecutable();
  if (!executable) throw new Error(t("cli.error.gitNotFound"));
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  // GIT_CONFIG affects `git config` only. Read the same config that diff will use.
  for (const key of Object.keys(env)) if (key.toUpperCase() === "GIT_CONFIG") delete env[key];
  const git = (args: string[]) => {
    const result = spawnSync(executable, ["--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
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
  const subdir = requireGit(["rev-parse", "--show-prefix"]).replace(/\r?\n$/, "");
  let base: string | undefined;
  if (mode === "staged") {
    // On an unborn branch Git compares the index with an empty tree.
    base = requireGit(["rev-parse", "--verify", "--quiet", "HEAD"], 1).trim() || undefined;
  } else if (ref !== undefined) {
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
  const empty = () => scan({ gitRoot: root, paths: [], workspaceBoundary: subdir, current: { root } });
  const scratch = mkdtempSync(join(tmpdir(), "chous-git-"));
  try {
    let paths: string[];
    if (mode === "changed") {
      const changed = diff([base!]);
      const untracked = requireGit(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."]);
      paths = safePaths((changed + untracked).split("\0"));
    } else {
      const indexPath = requireGit(["rev-parse", "--path-format=absolute", "--git-path", "index"]).replace(/\r?\n$/, "");
      const limit = 256 * 1024 * 1024;
      const index = readBytes(indexPath, limit + 1);
      if (!index.length && !statSync(indexPath, { throwIfNoEntry: false })) return await empty();
      if (!index.length || index.length > limit) throw new Error(t("cli.error.stagedIndex"));
      env.GIT_INDEX_FILE = join(scratch, "index");
      writeFileSync(env.GIT_INDEX_FILE, index);
      if (requireGit(["-C", root, "ls-files", "--unmerged", "-z"])) throw new Error(t("cli.error.stagedIndex"));
      paths = safePaths(diff(["--cached", "--ita-invisible-in-index", ...(base ? [base] : [])]).split("\0"));
    }
    if (!paths.length) return await empty();
    const scope = gitScanScope(paths, subdir);

    // ls-tree and ls-files both delimit the header with a tab and the path with NUL.
    // Read the commit directly so checkout hooks, filters and the live index cannot change it.
    const snapshot = async (commit?: string): Promise<Contents> => {
      const entries = commit
        ? requireGit(["ls-tree", "-rz", "--full-tree", commit])
        : requireGit(["-C", root, "ls-files", "--stage", "-z"]);
      const gitIndex: Tracked = { files: new Set(), links: new Set(), gitlinks: new Set(), longPaths: [] };
      const files: IndexFile[] = [];
      for (const entry of entries.split("\0")) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const fields = entry.slice(0, tab).split(" ");
        const fileMode = fields[0];
        const oid = fields[commit ? 2 : 1];
        const path = entry.slice(tab + 1);
        if (!oid || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || !safePath(path)) continue;
        if (fileMode === "160000") gitIndex.gitlinks.add(path);
        const regular = fileMode === "100644" || fileMode === "100755";
        if (path === ".gitmodules") gitIndex.modulesBlob = regular ? oid : null;
        if (regular) files.push({ path, oid });
      }

      // Intent-to-add and a staged empty file share a blob ID. Only the index has intents.
      const intent = new Set<string>();
      if (!commit && files.some(({ oid }) => isEmptyGitBlob(oid))) {
        const additions = (visibility: string) => requireGit(["-C", root, "diff", "--cached", visibility, "--name-only", "-z",
          "--no-relative", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--diff-filter=A",
          ...(base ? [base] : []), "--", "."]).split("\0");
        const staged = new Set(additions("--ita-invisible-in-index"));
        for (const path of additions("--ita-visible-in-index")) if (!staged.has(path)) intent.add(path);
      }

      const checkout = join(scratch, commit ? "base" : "staged");
      mkdirSync(checkout);
      const materialized: IndexFile[] = [];
      const otherManifests: IndexFile[] = [];
      const ancestors = ancestorDirs(scope);
      for (const file of files) {
        const { path, oid } = file;
        if (intent.has(path)) continue;
        gitIndex.files.add(path);
        if (isEmptyGitBlob(oid)) (gitIndex.emptyFiles ??= new Set()).add(path);
        if (path.length >= 260) gitIndex.longPaths.push(path);
        const name = basename(path);
        const parent = path.slice(0, path.lastIndexOf("/"));
        if (inScanScope(path, scope) || name === ".gitignore" || name === ".gitattributes"
          || (ancestors.has(parent) && PROJECT_CONTEXT_FILES.includes(name))) materialized.push(file);
        else if (name === "package.json") otherManifests.push(file);
      }
      const blobs = new Map<string, StagedBlob>();
      gitIndex.blobs = blobs;
      const conflicts: ConflictCandidates | undefined = mode === "staged" || !scope
        ? { changed: mode === "staged" ? new Set(paths) : undefined, candidates: new Set() } : undefined;
      try {
        if (materialized.length) await exportBlobs(executable, root, env, checkout, materialized, blobs, conflicts);
        if (otherManifests.length && looksLikeMonorepo(checkout)) {
          await exportBlobs(executable, root, env, checkout, otherManifests, blobs);
        }
      } catch (error) {
        const detail = visible(error instanceof Error ? error.message : String(error));
        throw new Error(t("cli.error.gitChanges", { detail }));
      }
      if (conflicts) {
        gitIndex.conflicts = indexedConflictMarkers(root, env.GIT_INDEX_FILE, conflicts.candidates, commit);
        // Git must release the private index even if the subsequent scan fails.
        await gitIndex.conflicts;
      }
      return { root: checkout, gitIndex };
    };
    const current = mode === "staged" ? await snapshot() : { root };
    return await scan({
      gitRoot: root, paths, relevantDirs: scope, workspaceBoundary: subdir, current,
      baseline: base ? () => snapshot(base) : undefined,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
