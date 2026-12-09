import { closeSync, constants, fstatSync, openSync, readdir, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { GlobOptions } from "tinyglobby";
import { noteReadError } from "./scan-errors";

/** tinyglobby converts backslashes in cwd to slashes even on POSIX. Keep that conversion off literal names. */
export async function walkGlob(pattern: string | string[], opts: GlobOptions & { cwd: string; followSymbolicLinks: false }): Promise<string[]> {
  const { glob } = await import("tinyglobby");
  const { cwd } = opts;
  if (sep !== "/" || !cwd.includes("\\")) return glob(pattern, opts);

  // In a link-free walk readdir is the only filesystem operation. Keep matches relative
  // to a virtual root and translate each directory read to the real working directory.
  const rootedReaddir = new Proxy(readdir, {
    apply: (read, self, [path, ...args]) => Reflect.apply(read, self, [join(cwd, path), ...args]),
  });
  const matches = await glob(pattern, { ...opts, cwd: "/", absolute: false, fs: { readdir: rootedReaddir } });
  return opts.absolute ? matches.map((rel) => join(cwd, rel)) : matches;
}

/** What chous reads of any one file. The checks need a file's start, or a manifest; nothing needs more. */
export const READ_LIMIT = 16 * 1024 * 1024;

/**
 * The first `limit` bytes of a regular file, or nothing. A device, FIFO or
 * socket is never read: a committed symlink to /dev/zero would never end, and
 * /dev/tty would wait for a keypress. Opened non-blocking, checked after open.
 */
export function readBytes(path: string, limit = READ_LIMIT, fromEnd = false): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return Buffer.alloc(0);
    const size = Math.min(stat.size, limit);
    const start = fromEnd ? stat.size - size : 0;
    const buf = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const n = readSync(fd, buf, read, size - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } catch (error) {
    noteReadError(path, error);
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A regular file's content hash, read in chunks so a large file never sits in
 * memory; undefined for anything that is not a regular file. The same caution
 * as readBytes: opened non-blocking, checked after open.
 */
export function hashFile(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(stat.size, 1024 * 1024)));
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) hash.update(chunk.subarray(0, n));
    return hash.digest("hex");
  } catch (error) {
    noteReadError(path, error);
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The last `bytes` bytes of a regular file: where a disk image keeps its signature. */
export const readTail = (path: string, bytes: number) => readBytes(path, bytes, true);

/** A regular file's text (UTF-8), up to `limit` bytes; "" when it cannot be read as one. */
export const readText = (path: string, limit = READ_LIMIT) => readBytes(path, limit).toString("utf8");

/** Same bounded, non-blocking read as readBytes, for callers scheduling several files. */
export async function readBytesAsync(path: string, limit = READ_LIMIT): Promise<Buffer> {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return Buffer.alloc(0);
      const bytes = Buffer.alloc(Math.min(stat.size, limit));
      let read = 0;
      while (read < bytes.length) {
        const { bytesRead } = await file.read(bytes, read, bytes.length - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      return bytes.subarray(0, read);
    } finally {
      await file.close();
    }
  } catch (error) {
    noteReadError(path, error);
    return Buffer.alloc(0);
  }
}

export function toDisplayPath(absPath: string, root: string): string {
  const rel = relative(root, absPath) || ".";
  // Uniformly display as posix style to avoid inconsistent output on Windows/Mac
  return rel.split(sep).join("/");
}

export function appendGitIgnoreFile(
  allPatterns: string[],
  content: string,
  prefix: string,
): void {
  // Parent directory names are literal even when they contain gitignore syntax.
  prefix = prefix.replace(/[\\*?[\]#!]/g, "\\$&");
  const lines = content.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
  for (let line of lines) {
    const isNegation = line.startsWith("!");
    if (isNegation) line = line.slice(1);

    const hasSlash = line.slice(0, -1).includes("/");
    let p = line;
    if (hasSlash || p.startsWith("/")) {
      // Has slash or starts with slash → relative to this .gitignore's directory.
      // At the root the leading slash stays: `/*.js` is the root's files only, `*.js` would be every directory's.
      if (p.startsWith("/") && prefix) p = p.slice(1);
      p = prefix + p;
    } else {
      // No slash → match this name in current directory and any subdirectories
      p = prefix + "**/" + p;
    }

    if (isNegation) p = "!" + p;
    allPatterns.push(p);
  }
}

/**
 * Load .gitignore patterns relative to root.
 * `rootOnly` skips the expensive nested-gitignore walk — enough for shallow scans.
 */
export async function loadGitIgnorePatterns(
  root: string,
  opts?: { rootOnly?: boolean; skip?: string[] },
): Promise<string[]> {
  const files = opts?.rootOnly ? [".gitignore"] : await walkGlob("**/.gitignore", {
    cwd: root,
    dot: true,
    ignore: ["**/node_modules/**", "**/.git/**", ...(opts?.skip ?? [])],
    followSymbolicLinks: false,
  }).catch(() => []);
  return gitIgnorePatternsFrom(root, files);
}

export function gitIgnorePatternsFrom(root: string, files: string[]): string[] {
  const patterns: string[] = [];
  // Parent rules must precede their children's even when directory reads finish out of order.
  files.sort((a, b) => a.length - b.length);
  for (const path of files) {
    const dir = dirname(path);
    appendGitIgnoreFile(patterns, readText(resolve(root, path)), dir === "." ? "" : dir + "/");
  }
  return patterns;
}
