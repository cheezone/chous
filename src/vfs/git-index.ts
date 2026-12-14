/**
 * What git tracks, read directly from `.git/index` for a standalone index: the files
 * that are committed, whatever .gitignore says and whatever folder they sit
 * in. A force-added `.DS_Store` is committed; a `build/` in the index is too.
 *
 * Supports index versions 2, 3 and 4 (path prefix compression), SHA-1 and
 * SHA-256 repositories, and worktrees whose `.git` is a file. Symlinks are
 * kept apart: chous follows one only where it points inside the repository.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { appendGitIgnoreFile, readBytes, readText, READ_LIMIT } from "../fsutil";
import { resolve, sep } from "node:path";
import { gitExecutable } from "./git-executable";
import { noteScanError } from "../scan-errors";

/** The git directory of `root` when `root` is a repository's top level. */
function gitDir(root: string): string | undefined {
  const dotGit = resolve(root, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const pointer = /^gitdir:[ \t]*(.+)$/m.exec(readText(dotGit, 4096))?.[1]?.trim();
    return pointer ? resolve(root, pointer) : undefined;
  } catch {
    return undefined;
  }
}

function commonDir(dir: string): string {
  const common = readText(resolve(dir, "commondir"), 4096).trim();
  return common ? resolve(dir, common) : dir;
}

/** `extensions.objectFormat = sha256` makes object names 32 bytes, not 20. */
function hashSize(dir: string): number {
  const config = readText(resolve(commonDir(dir), "config"), 1024 * 1024);
  let extensions = false;
  let size = 20;
  for (const line of config.split(/\r?\n/)) {
    if (/^[ \t]*\[/.test(line)) extensions = /^[ \t]*\[[ \t]*extensions[ \t]*\]/i.test(line);
    else if (extensions) {
      const setting = /^[ \t]*objectformat[ \t]*=[ \t]*("sha256"|sha256|"sha1"|sha1)[ \t]*(?:[;#].*)?$/i.exec(line);
      if (setting) size = /sha256/i.test(setting[1]!) ? 32 : 20;
    }
  }
  return size;
}

export type StagedBlob = { oid: string; size: number; tail?: Buffer };

export type Tracked = {
  files: Set<string>;
  conflicts?: Promise<Map<string, number>>;
  blobs?: ReadonlyMap<string, StagedBlob>;
  /** Stage-zero regular files with the empty blob as their content. */
  emptyFiles?: Set<string>;
  links: Set<string>;
  gitlinks: Set<string>;
  longPaths: string[];
  /** Undefined when absent, null when conflicted or not a regular file. */
  modulesBlob?: string | null;
};
const emptyIndex = (): Tracked => ({ files: new Set(), links: new Set(), gitlinks: new Set(), longPaths: [] });
const emptySha1 = createHash("sha1").update("blob 0\0").digest();
const emptySha256 = createHash("sha256").update("blob 0\0").digest();
const emptyBlobIds = new Set([emptySha1.toString("hex"), emptySha256.toString("hex")]);

export const isEmptyGitBlob = (oid: string): boolean => emptyBlobIds.has(oid);

function addTracked(result: Tracked, mode: number, path: string, stage: number): void {
  if (!path || /^\/|(^|\/)\.\.(\/|$)/.test(path)) return;
  // On POSIX a backslash is an ordinary filename character.
  if (sep === "\\" && /\\|^[a-z]:/i.test(path)) return;
  if (mode >>> 12 === 0o10) result.files.add(path);
  else if (mode >>> 12 === 0o12) result.links.add(path);
  else if (mode === 0o160000 && stage === 0) result.gitlinks.add(path);
  else return;
  // String.length counts UTF-16 code units. Leave the checkout prefix out of the measurement.
  if (stage === 0 && path.length >= 260) result.longPaths.push(path);
}

/** Let Git expand sparse directory entries or combine a split index with its shared entries. */
function expandedIndex(root: string, dir: string): Tracked | undefined {
  try {
    const git = gitExecutable();
    if (!git) return undefined;
    const entries = execFileSync(git, ["--no-optional-locks", "-c", "core.fsmonitor=false",
      "--git-dir", dir, "--work-tree", root, "ls-files", "--stage", "-z"], {
      cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_INDEX_FILE: resolve(dir, "index") },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
    });
    const result = emptyIndex();
    for (const entry of entries.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const path = entry.slice(tab + 1);
      const stage = Number(entry[tab - 1]);
      const mode = parseInt(entry.slice(0, 6), 8);
      const oid = entry.slice(7, tab - 2);
      addTracked(result, mode, path, stage);
      if (stage === 0 && result.files.has(path) && isEmptyGitBlob(oid)) (result.emptyFiles ??= new Set()).add(path);
      if (path === ".gitmodules") result.modulesBlob = stage === 0 && mode >>> 12 === 0o10 ? oid : null;
    }
    return result;
  } catch {
    return undefined;
  }
}

/** Regular files git tracks under `root`, relative and posix; undefined when there is no readable index. */
export const trackedPaths = (root: string) => tracked(root)?.files;

/** What git tracks under `root`: regular files, and symlinks apart (followed only where they point inside it). */
export function tracked(root: string): Tracked | undefined {
  const dir = gitDir(root);
  if (!dir) return undefined;
  const path = resolve(dir, "index");
  const buf = readBytes(path, 256 * 1024 * 1024 + 1);
  const result = buf.length <= 256 * 1024 * 1024 ? parseIndex(root, dir, buf) : undefined;
  if (!result && (buf.length || existsSync(path))) noteScanError(path, "Unreadable or unsupported Git index");
  return result;
}

function parseIndex(root: string, dir: string, buf: Buffer): Tracked | undefined {
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") return undefined;
  const version = buf.readUInt32BE(4);
  const count = buf.readUInt32BE(8);
  if (version < 2 || version > 4) return undefined;
  const hash = hashSize(dir);
  const contentEnd = buf.length - hash;
  if (contentEnd < 12) return undefined;
  const checksum = buf.subarray(contentEnd);
  // Git writes a zero-filled trailer when index.skipHash is enabled.
  if (!checksum.every((byte) => byte === 0)
    && !createHash(hash === 32 ? "sha256" : "sha1").update(buf.subarray(0, contentEnd)).digest().equals(checksum)) return undefined;
  const fixed = 40 + hash; // ctime, mtime, dev, ino, mode, uid, gid, size, object name
  const emptyBlob = hash === 32 ? emptySha256 : emptySha1;
  const result = emptyIndex();
  let offset = 12;
  let previous: Buffer = Buffer.alloc(0);
  for (let i = 0; i < count; i++) {
    const start = offset;
    if (offset + fixed + 2 > contentEnd) return undefined;
    const mode = buf.readUInt32BE(offset + 24);
    const flags = buf.readUInt16BE(offset + fixed);
    offset += fixed + 2;
    if (version >= 3 && flags & 0x4000) offset += 2; // extended flags
    if (offset >= contentEnd) return undefined;
    let path: string;
    if (version === 4) {
      // Strip N bytes from the previous path, then append the NUL-terminated rest.
      let byte = buf[offset++]!;
      let strip = byte & 0x7f;
      while (byte & 0x80) {
        if (offset >= contentEnd) return undefined;
        byte = buf[offset++]!;
        strip = (strip + 1) * 128 + (byte & 0x7f);
        if (strip > previous.length) return undefined;
      }
      const end = buf.indexOf(0, offset);
      if (end < 0 || end >= contentEnd || strip > previous.length) return undefined;
      // Git can share part of a UTF-8 character between adjacent names.
      previous = Buffer.concat([previous.subarray(0, previous.length - strip), buf.subarray(offset, end)]);
      path = previous.toString("utf8");
      offset = end + 1;
    } else {
      const end = buf.indexOf(0, offset);
      if (end < 0 || end >= contentEnd) return undefined;
      path = buf.toString("utf8", offset, end);
      // Entries are padded with NULs to a multiple of 8 bytes.
      offset = start + ((end - start + 8) & ~7);
      if (offset > contentEnd) return undefined;
    }
    const stage = (flags >> 12) & 3;
    addTracked(result, mode, path, stage);
    if (stage === 0 && buf[start + 40] === emptyBlob[0] && result.files.has(path)
      && buf.subarray(start + 40, start + fixed).equals(emptyBlob)) (result.emptyFiles ??= new Set()).add(path);
    if (path === ".gitmodules") result.modulesBlob = stage === 0 && mode >>> 12 === 0o10 ? buf.toString("hex", start + 40, start + fixed) : null;
  }
  // Extensions follow all entries and precede the trailing index checksum.
  let needsExpansion = false;
  while (offset < contentEnd) {
    if (offset + 8 > contentEnd) return undefined;
    const size = buf.readUInt32BE(offset + 4);
    if (offset + 8 + size > contentEnd) return undefined;
    const signature = buf.toString("latin1", offset, offset + 4);
    if (signature === "link" || signature === "sdir") needsExpansion = true;
    else if (!/^[A-Z]/.test(signature)) return undefined; // Unknown mandatory extension.
    offset += 8 + size;
  }
  return needsExpansion ? expandedIndex(root, dir) : result;
}

/** Compare gitlinks with the same index's .gitmodules, including in a sparse checkout. */
export function undeclaredSubmodules(root: string, index: Tracked): string[] {
  if (!index.gitlinks.size || index.modulesBlob === null) return [];
  if (index.modulesBlob === undefined) return [...index.gitlinks];
  const dir = gitDir(root);
  const git = gitExecutable();
  if (!git || !dir) return [];
  const args = ["--no-replace-objects", "--git-dir", dir];
  const options = {
    cwd: root, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
    encoding: "utf8", timeout: 10_000, maxBuffer: READ_LIMIT, windowsHide: true,
  } as const;
  const size = spawnSync(git, [...args, "cat-file", "-s", index.modulesBlob], options);
  if (size.status !== 0 || Number(size.stdout) > READ_LIMIT) return [];
  // Git handles quoting, continuations and subsection names. Ignore includes and never fetch a missing blob.
  const result = spawnSync(git, [...args, "config", "--no-includes", "--null",
    "--blob", index.modulesBlob, "--get-regexp", "^submodule\\..+\\.path$"], options);
  // Status 1 with no diagnostic means the config parsed but contained no matching key.
  if (result.error || result.stderr || (result.status !== 0 && result.status !== 1)) return [];
  const paths = new Set(result.stdout.split("\0").map((entry) => entry.slice(entry.indexOf("\n") + 1)));
  return [...index.gitlinks].filter((path) => !paths.has(path));
}

/** Find the first complete conflict block in each indexed text file. */
const runGit = promisify(execFile);

export async function indexedConflictMarkers(root: string, indexPath?: string, selected?: ReadonlySet<string>, commit?: string): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  if (selected?.size === 0) return found;
  const dir = gitDir(root);
  const git = gitExecutable();
  if (!dir || !git) return found;
  const batches: string[][] = [[]];
  let commandLength = 0;
  for (const path of selected ?? []) {
    const pathspec = ":(top,literal)" + path;
    if (commandLength && commandLength + pathspec.length + 3 > 16_000) {
      batches.push([]);
      commandLength = 0;
    }
    batches.at(-1)!.push(pathspec);
    commandLength += pathspec.length + 3;
  }
  for (const pathspecs of batches) {
    let stdout: string;
    try {
      ({ stdout } = await runGit(git, [
        "--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false",
        "--git-dir", dir, "--work-tree", root, "grep", ...(commit ? [] : ["--cached"]), "--no-recurse-submodules",
        "--no-textconv", "--full-name", "--no-heading", "--no-break", "--no-column", "--color=never",
        ...(selected ? ["--threads", "2"] : []),
        "-I", "-n", "-z", "-o", "-E", "-e", "^(<{7}[[:blank:]]|={7}[[:space:]]*$|>{7}[[:blank:]])", ...(commit ? [commit] : []), "--", ...pathspecs,
      ], {
        cwd: root,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_INDEX_FILE: indexPath ?? resolve(dir, "index") },
        encoding: "utf8", timeout: 10_000, maxBuffer: READ_LIMIT, windowsHide: true,
      }));
    } catch {
      continue;
    }
    let previous: string | undefined;
    const blocks: Array<{ line: number; separated: boolean }> = [];
    // Git emits path NUL line-number NUL match LF, even for paths containing newlines.
    for (const [, file, line, marker] of stdout.matchAll(/([^\0]+)\0(\d+)\0([<=>])[^\n]*\n/g)) {
      // A tree search prefixes each path with the exact revision and a colon.
      const path = commit ? file!.slice(commit.length + 1) : file!;
      if (path !== previous) {
        blocks.length = 0;
        previous = path;
      }
      if (marker === "<") {
        blocks.push({ line: Number(line), separated: false });
      } else if (marker === "=") {
        const block = blocks.at(-1);
        if (block) block.separated = true;
      } else {
        const block = blocks.pop();
        if (block?.separated && block.line < (found.get(path) ?? Infinity)) found.set(path, block.line);
      }
    }
  }
  return found;
}

type IgnoreConfig = { excludesFile?: string; ignoreCase?: string };

/** Read ordinary assignments without launching a process on every scan. */
function readIgnoreConfig(config: string, settings: IgnoreConfig, gitDirs: string[]): boolean {
  let core = false;
  let simple = true;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[[ \t]*([^\]\s".]+)/.exec(line)?.[1]?.toLowerCase();
    if (section) {
      if (section === "include") simple = false;
      if (section === "includeif") {
        // Only skip conditions whose literal absolute prefix cannot match
        // either spelling of the Git directory. Git evaluates the rest.
        const condition = /^\[includeIf[ \t]+"gitdir(\/i)?:([^"\\?*[\]]+\/)"\][ \t]*(?:[#;].*)?$/i.exec(line);
        const prefix = condition?.[2];
        const absolute = sep === "\\" ? /^[a-z]:\//i : /^\//;
        if (!prefix || !absolute.test(prefix) || prefix.includes("//") || /(?:^|\/)\.{1,2}\//.test(prefix) ||
          !gitDirs.length || !gitDirs.every((path) => absolute.test(path))) {
          simple = false;
        } else {
          const fold = (path: string) => condition?.[1] || sep === "\\" ? path.toLowerCase() : path;
          if (gitDirs.some((path) => fold(path).startsWith(fold(prefix)))) simple = false;
        }
      }
      core = /^\[[ \t]*core[ \t]*\]/i.test(line);
    } else if (core) {
      const assignment = /^(ignorecase|excludesfile)(?:[ \t]*=[ \t]*(.*))?$/i.exec(line);
      if (!assignment) continue;
      const value = assignment[2];
      if (value !== undefined && /["\\;#]/.test(value)) simple = false;
      if (assignment[1]!.toLowerCase() === "ignorecase") settings.ignoreCase = value ?? "true";
      else settings.excludesFile = value?.replace(/^"(.*)"$/, "$1");
    }
  }
  return simple;
}

const ignoreConfigKey = /^(?:core\.(?:ignorecase|excludesfile)|include(?:if\..+)?\.path|extensions\.worktreeconfig)$/i;

function hasIgnoreConfigOverrides(env: NodeJS.ProcessEnv): boolean {
  if (env.GIT_CONFIG_COUNT && Object.keys(env).some((key) => /^GIT_CONFIG_KEY_\d+$/i.test(key) && ignoreConfigKey.test(env[key] ?? ""))) return true;
  // Git serializes `-c` settings as single-quoted keys or whole assignments.
  if (!env.GIT_CONFIG_PARAMETERS) return false;
  return /(?:core\.(?:ignorecase|excludesfile)|include(?:if\.[^\n]+)?\.path|extensions\.worktreeconfig)(?:'|=)/i.test(env.GIT_CONFIG_PARAMETERS);
}

function gitIgnoreConfig(root: string, dir: string, env: NodeJS.ProcessEnv): IgnoreConfig | undefined {
  const git = gitExecutable();
  if (!git) return undefined;
  const gitEnv: NodeJS.ProcessEnv = { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
  for (const key of Object.keys(gitEnv)) if (key.toUpperCase() === "GIT_CONFIG") delete gitEnv[key];
  const result = spawnSync(git, ["--git-dir", dir, "--work-tree", root, "config", "--includes", "--null",
    "--get-regexp", "^core\\.(ignorecase|excludesfile)$"], {
    cwd: root, env: gitEnv, encoding: "utf8", windowsHide: true, timeout: 1_000, maxBuffer: READ_LIMIT,
  });
  if (result.status !== 0) return undefined;
  const settings: IgnoreConfig = {};
  for (const entry of result.stdout.split("\0")) {
    const newline = entry.indexOf("\n");
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const value = newline < 0 ? undefined : entry.slice(newline + 1);
    if (key === "core.ignorecase") settings.ignoreCase = value ?? "true";
    else if (key === "core.excludesfile") settings.excludesFile = value;
  }
  return settings;
}

/**
 * What git hides on this machine besides the repository's .gitignore files:
 * `$GIT_DIR/info/exclude`, and the file `core.excludesFile` names (by default
 * `$XDG_CONFIG_HOME/git/ignore`). Both are personal, so they hide untracked
 * files only: what is committed stays what the repository says. Patterns are
 * relative to `root`, the repository's top level; none outside a repository.
 */
export function repositoryIgnoreSettings(root: string, env: NodeJS.ProcessEnv = process.env): { ignoreCase: boolean; patterns: string[] } {
  const dir = gitDir(root);
  if (!dir) return { ignoreCase: true, patterns: [] };
  // A linked worktree keeps info/ in the main repository's git directory.
  const shared = commonDir(dir);
  const home = env.HOME || env.USERPROFILE || homedir();
  const xdg = env.XDG_CONFIG_HOME || resolve(home, ".config");
  // Global, then the repository's own config: a later setting wins. GIT_CONFIG_GLOBAL replaces the global files, as in git.
  const globals = env.GIT_CONFIG_GLOBAL ? [resolve(env.GIT_CONFIG_GLOBAL)] : [resolve(xdg, "git/config"), resolve(home, ".gitconfig")];
  const local = readText(resolve(shared, "config"), 1024 * 1024);
  const configs = [...globals.map((path) => readText(path, 1024 * 1024)), local];
  if (env.GIT_CONFIG_SYSTEM && !env.GIT_CONFIG_NOSYSTEM) configs.unshift(readText(resolve(env.GIT_CONFIG_SYSTEM), 1024 * 1024));
  const simple: IgnoreConfig = {};
  let gitDirs: string[] = [];
  if (configs.some((config) => /\[includeif\b/i.test(config))) {
    try {
      gitDirs = [dir, realpathSync(dir)].map((p) => p.split(sep).join("/").replace(/\/+$/, "") + "/");
    } catch { /* leave conditional config to Git */ }
  }
  const requiresGit = configs.map((config) => readIgnoreConfig(config, simple, gitDirs)).includes(false)
    || hasIgnoreConfigOverrides(env) || /^[ \t]*worktreeconfig(?:[ \t]*=|[ \t]*$)/im.test(local);
  const { excludesFile, ignoreCase } = (requiresGit ? gitIgnoreConfig(root, dir, env) : undefined) ?? simple;
  const global = excludesFile !== undefined ? resolve(root, excludesFile.replace(/^~(?=$|[\\/])/, home)) : resolve(xdg, "git/ignore");
  // Lowest precedence first, as git reads them: the global file, then info/exclude; .gitignore files come after both.
  const patterns: string[] = [];
  for (const file of [global, resolve(shared, "info/exclude")]) appendGitIgnoreFile(patterns, readText(file, 1024 * 1024), "");
  const ignoreCaseValue = ignoreCase?.trim();
  return { ignoreCase: /^(?:yes|on|true|[+-]?(?:0*[1-9]\d*|0x0*[1-9a-f][\da-f]*))$/i.test(ignoreCaseValue ?? ""), patterns };
}

export const personalExcludes = (root: string, env: NodeJS.ProcessEnv = process.env): string[] => repositoryIgnoreSettings(root, env).patterns;

