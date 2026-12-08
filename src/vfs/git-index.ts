/**
 * What git tracks, read directly from `.git/index` for a standalone index: the files
 * that are committed, whatever .gitignore says and whatever folder they sit
 * in. A force-added `.DS_Store` is committed; a `build/` in the index is too.
 *
 * Supports index versions 2, 3 and 4 (path prefix compression), SHA-1 and
 * SHA-256 repositories, and worktrees whose `.git` is a file. Symlinks are
 * kept apart: chous follows one only where it points inside the repository.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { appendGitIgnoreFile, readBytes, readText, READ_LIMIT } from "../fsutil";
import { resolve, sep } from "node:path";
import { gitExecutable } from "./git-executable";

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

/** `extensions.objectFormat = sha256` makes object names 32 bytes, not 20. */
function hashSize(dir: string): number {
  try {
    return /objectformat[ \t]*=[ \t]*sha256/i.test(readText(resolve(dir, "config"), 1024 * 1024)) ? 32 : 20;
  } catch {
    return 20;
  }
}

type Tracked = {
  files: Set<string>;
  links: Set<string>;
  gitlinks: Set<string>;
  longPaths: string[];
  /** Undefined when absent, null when conflicted or not a regular file. */
  modulesBlob?: string | null;
};
const emptyIndex = (): Tracked => ({ files: new Set(), links: new Set(), gitlinks: new Set(), longPaths: [] });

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
      addTracked(result, mode, path, stage);
      if (path === ".gitmodules") result.modulesBlob = stage === 0 && mode >>> 12 === 0o10 ? entry.slice(7, tab - 2) : null;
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
  // Large repositories have indexes of tens of megabytes; the cap only stops a link to a device.
  const buf = readBytes(resolve(dir, "index"), 256 * 1024 * 1024);
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "DIRC") return undefined;
  const version = buf.readUInt32BE(4);
  const count = buf.readUInt32BE(8);
  if (version < 2 || version > 4) return undefined;
  const hash = hashSize(dir);
  const fixed = 40 + hash; // ctime, mtime, dev, ino, mode, uid, gid, size, object name
  const result = emptyIndex();
  let offset = 12;
  let previous: Buffer = Buffer.alloc(0);
  for (let i = 0; i < count; i++) {
    const start = offset;
    if (offset + fixed + 2 > buf.length) return undefined;
    const mode = buf.readUInt32BE(offset + 24);
    const flags = buf.readUInt16BE(offset + fixed);
    offset += fixed + 2;
    if (version >= 3 && flags & 0x4000) offset += 2; // extended flags
    let path: string;
    if (version === 4) {
      // Strip N bytes from the previous path, then append the NUL-terminated rest.
      let byte = buf[offset++]!;
      let strip = byte & 0x7f;
      while (byte & 0x80) {
        byte = buf[offset++]!;
        strip = (strip + 1) * 128 + (byte & 0x7f);
        if (strip > previous.length) return undefined;
      }
      const end = buf.indexOf(0, offset);
      if (end < 0 || strip > previous.length) return undefined;
      // Git can share part of a UTF-8 character between adjacent names.
      previous = Buffer.concat([previous.subarray(0, previous.length - strip), buf.subarray(offset, end)]);
      path = previous.toString("utf8");
      offset = end + 1;
    } else {
      const end = buf.indexOf(0, offset);
      if (end < 0) return undefined;
      path = buf.toString("utf8", offset, end);
      // Entries are padded with NULs to a multiple of 8 bytes.
      offset = start + ((end - start + 8) & ~7);
    }
    const stage = (flags >> 12) & 3;
    addTracked(result, mode, path, stage);
    if (path === ".gitmodules") result.modulesBlob = stage === 0 && mode >>> 12 === 0o10 ? buf.toString("hex", start + 40, start + fixed) : null;
  }
  // Extensions follow all entries and precede the trailing index checksum.
  while (offset + 8 <= buf.length - hash) {
    const size = buf.readUInt32BE(offset + 4);
    if (offset + 8 + size > buf.length - hash) return undefined;
    const signature = buf.toString("latin1", offset, offset + 4);
    if (signature === "link" || signature === "sdir") return expandedIndex(root, dir);
    offset += 8 + size;
  }
  return result;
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
export function indexedConflictMarkers(root: string): Map<string, number> {
  const found = new Map<string, number>();
  const dir = gitDir(root);
  const git = gitExecutable();
  if (!dir || !git) return found;
  const result = spawnSync(git, [
    "--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false",
    "--git-dir", dir, "--work-tree", root, "grep", "--cached", "--no-recurse-submodules",
    "--no-textconv", "--full-name", "--no-heading", "--no-break", "--no-column", "--color=never",
    "-I", "-n", "-z", "-o", "-E", "-e", "^(<{7}[[:blank:]]|={7}[[:space:]]*$|>{7}[[:blank:]])", "--",
  ], {
    cwd: root,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_INDEX_FILE: resolve(dir, "index") },
    encoding: "utf8", timeout: 10_000, maxBuffer: READ_LIMIT, windowsHide: true,
  });
  if (result.error || result.status !== 0) return found;

  let previous: string | undefined;
  const blocks: Array<{ line: number; separated: boolean }> = [];
  // Git emits path NUL line-number NUL match LF, even for paths containing newlines.
  for (const [, path, line, marker] of result.stdout.matchAll(/([^\0]+)\0(\d+)\0([<=>])[^\n]*\n/g)) {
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
      if (block?.separated && block.line < (found.get(path!) ?? Infinity)) found.set(path!, block.line);
    }
  }
  return found;
}

/** `excludesFile` in a config file's `[core]` section; the last one wins, as in git. */
function excludesFileIn(config: string): string | undefined {
  let core = false;
  let found: string | undefined;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[([^\]\s"]+)/.exec(line);
    if (section) core = section[1]!.toLowerCase() === "core";
    else if (core) {
      const m = /^excludesfile[ \t]*=[ \t]*(.*)$/i.exec(line);
      if (m) found = m[1]!.replace(/^"(.*)"$/, "$1").trim();
    }
  }
  return found;
}

/**
 * What git hides on this machine besides the repository's .gitignore files:
 * `$GIT_DIR/info/exclude`, and the file `core.excludesFile` names (by default
 * `$XDG_CONFIG_HOME/git/ignore`). Both are personal, so they hide untracked
 * files only: what is committed stays what the repository says. Patterns are
 * relative to `root`, the repository's top level; none outside a repository.
 */
export function personalExcludes(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = gitDir(root);
  if (!dir) return [];
  // A linked worktree keeps info/ in the main repository's git directory.
  const common = readText(resolve(dir, "commondir"), 4096).trim();
  const shared = common ? resolve(dir, common) : dir;
  const home = env.HOME || env.USERPROFILE || homedir();
  const xdg = env.XDG_CONFIG_HOME || resolve(home, ".config");
  // Global, then the repository's own config: a later setting wins. GIT_CONFIG_GLOBAL replaces the global files, as in git.
  const globals = env.GIT_CONFIG_GLOBAL ? [resolve(env.GIT_CONFIG_GLOBAL)] : [resolve(xdg, "git/config"), resolve(home, ".gitconfig")];
  let excludes: string | undefined;
  for (const config of [...globals, resolve(shared, "config")]) {
    excludes = excludesFileIn(readText(config, 1024 * 1024)) ?? excludes;
  }
  const global = excludes ? resolve(root, excludes.replace(/^~(?=$|[\\/])/, home)) : resolve(xdg, "git/ignore");
  // Lowest precedence first, as git reads them: the global file, then info/exclude; .gitignore files come after both.
  const patterns: string[] = [];
  for (const file of [global, resolve(shared, "info/exclude")]) appendGitIgnoreFile(patterns, readText(file, 1024 * 1024), "");
  return patterns;
}

