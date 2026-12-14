import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore from "ignore";
import picomatch from "picomatch";
import { gitIgnorePatternsFrom, loadGitIgnorePatterns, readText, toDisplayPath, walkGlob } from "../fsutil";
import { indexedConflictMarkers, repositoryIgnoreSettings, tracked as gitTracked, undeclaredSubmodules, type StagedBlob, type Tracked } from "./git-index";
import { gitignoreMatcher } from "./gitignore";
import { declaredNotOurs } from "./gitattributes";
import { ARTIFACT_DIRS, NOT_OURS } from "../taste/hygiene";
import type { PackageManagerName } from "../types";
import { pnpmWorkspacePatterns, stringList } from "./workspace-patterns";
import { LOCKFILES } from "../taste/js";
import { noteReadError } from "../scan-errors";

const HARD_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build"]);

const artifactNames = new Set(ARTIFACT_DIRS.map(({ dir }) => dir));
const artifactFree = new WeakMap<WorkspaceSnapshot, Set<string>>();
const indexConflicts = new WeakMap<WorkspaceSnapshot, Promise<Map<string, number>>>();

export function conflictsIn(snapshot: WorkspaceSnapshot): Promise<Map<string, number>> | undefined {
  return indexConflicts.get(snapshot);
}

/** Unknown directories (shallow scans, tracked links) still get checked on disk. */
export function mayContainArtifacts(snapshot: WorkspaceSnapshot, absolute: string): boolean {
  return !artifactFree.get(snapshot)?.has(absolute);
}

// Extremely deep globstars backtrack on every path. Use the same supported patterns at every stage.
const supportedIgnore = (pattern: string) => (pattern.match(/\*\*/g)?.length ?? 0) <= 3;

/** Discover visible files and nested ignore files in the same directory read. */
function walkTree(root: string, skip: string[], ignoreCase: boolean) {
  const files: string[] = [];
  const ignoreFiles = new Map<string, string[]>();
  const excluded = new Set(skip.map(normalizeRel));
  const free = new Set<string>();
  const pending = [{ dir: "", visible: true, prune: [] as ReturnType<typeof gitignoreMatcher>[] }];
  while (pending.length) {
    const current = pending.pop()!;
    const { dir, visible } = current;
    let prune = current.prune;
    const absolute = resolve(root, dir);
    let entries;
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch (error) {
      noteReadError(absolute, error);
      continue;
    }
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const file = dir ? dir + "/.gitignore" : ".gitignore";
      const local = gitIgnorePatternsFrom(root, [file]).filter(supportedIgnore);
      if (local.length) {
        ignoreFiles.set(file, local);
        // A local exception can undo inherited rules. Leave those decisions to the full matcher.
        const matcher = gitignoreMatcher(local, ignoreCase);
        prune = local.some((rule) => rule.startsWith("!")) ? [matcher] : [...prune, matcher];
      }
    }
    // Non-ASCII names may have filesystem-specific case aliases. Probe those directories normally.
    if (entries.every(({ name }) => /^[a-z0-9_. -]+$/i.test(name) && !artifactNames.has(name.toLowerCase()))) free.add(absolute);
    for (const entry of entries) {
      const name = entry.name;
      const rel = dir ? dir + "/" + name : name;
      if (entry.isDirectory()) {
        // Git cannot re-include a file under an excluded directory. Indexed files are added separately.
        if (name !== ".git" && name !== "node_modules" && !excluded.has(rel) && !prune.some((matcher) => matcher.ignores(rel + "/"))) {
          pending.push({ dir: rel, visible: visible && !HARD_DIRS.has(name), prune });
        }
      } else if (entry.isFile()) {
        if (visible && !HARD_DIRS.has(name) && !excluded.has(rel)) files.push(rel);
      }
    }
  }
  const patterns = [...ignoreFiles].sort(([a], [b]) => a.length - b.length).flatMap(([, rules]) => rules);
  return { files, patterns, free };
}

export type VfsEntry = {
  stagedBlob?: StagedBlob;
  /** Absolute path */
  absPath: string;
  /** Path relative to root, posix separators */
  relPath: string;
  isDir: boolean;
  /** Always 0: sizes are not read while walking. Stat the file when a rule needs it. */
  size: number;
  name: string;
};

export type PackageManifestSnapshot = {
  exists: boolean;
  path: string;
  raw?: string;
  indent?: string;
  manager?: PackageManagerName;
  deps: Set<string>;
  /** dependency name -> section key it was found in */
  depSections: Map<string, "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies">;
  /** package.json scripts (name -> command). */
  scripts?: Record<string, string>;
  /**
   * Selected top-level package.json fields used by stack/kind detection
   * (packageManager, bin, exports, main, private, simple-git-hooks, …).
   */
  fields?: Record<string, unknown>;
};

export type WorkspaceInfo = {
  packages: string[];
  tool: string;
};

/** NOT_OURS, refined by what the repository declares in its .gitattributes files. */
function notOursOf(byRel: Map<string, VfsEntry>, root?: string, context?: Iterable<string>): { test(rel: string): boolean } {
  const files = new Map<string, string>();
  for (const [rel, entry] of byRel) if (!entry.isDir && entry.name === ".gitattributes") files.set(rel, readText(entry.absPath, 1024 * 1024));
  if (root && context) for (const rel of context) {
    if (basename(rel) === ".gitattributes" && !files.has(rel)) files.set(rel, readText(resolve(root, rel), 1024 * 1024));
  }
  const declared = declaredNotOurs(files);
  // A directory is not ours when a file directly in it would not be.
  const answers = new Map<string, boolean>();
  return { test(rel) {
    const known = answers.get(rel);
    if (known !== undefined) return known;
    const answer = declared(rel.endsWith("/") ? `${rel}\u0001` : rel) ?? NOT_OURS.test(rel);
    answers.set(rel, answer);
    return answer;
  } };
}

export type WorkspaceSnapshot = {
  root: string;
  /** Absolute paths of all visible entries (files + dirs) */
  visibleAbs: Set<string>;
  /** Relative (posix) -> entry */
  byRel: Map<string, VfsEntry>;
  /** Absolute -> entry */
  byAbs: Map<string, VfsEntry>;
  fileCount: number;
  /** Gitignore matcher for paths relative to `root`. */
  ig: { ignores(relPath: string): boolean };
  /**
   * Code and data that are not the project's: the names their tools define
   * (`NOT_OURS`), and what the repository's .gitattributes marks
   * `linguist-vendored` or `linguist-generated`. A directory ends in `/`.
   */
  notOurs: { test(rel: string): boolean };
  /** Regular files in the repository root's Git index. */
  tracked?: ReadonlySet<string>;
  /** Repository-relative paths from the index, including entries missing from the working tree. */
  checkout?: { longPaths: string[]; undeclaredSubmodules: string[] };
  /**
   * What git tracks although the repository's own .gitignore ignores it (a
   * repository root only): an ignored directory once (`dist/`, with its file
   * count); otherwise the file, or its directory when several share one.
   */
  ignoredTracked?: Array<{ path: string; files: string[] }>;
  manifest: PackageManifestSnapshot;
  workspace: WorkspaceInfo;
  exists(relOrAbs: string): boolean;
  isDirectory(relOrAbs: string): boolean;
  listDir(relOrAbs: string): VfsEntry[];
  /** Memory glob match; returns absolute paths */
  match(pattern: string | string[], opts?: { cwd?: string; onlyFiles?: boolean }): string[];
  childrenOf(relOrAbs: string): VfsEntry[];
};

const MANAGERS: PackageManagerName[] = ["npm", "pnpm", "yarn", "bun"];

function isManager(value: string): value is PackageManagerName {
  return (MANAGERS as string[]).includes(value);
}

function managerFromField(value: unknown): PackageManagerName | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.split("@")[0]?.trim() ?? "";
  return isManager(name) ? name : undefined;
}

function managerFromLockfile(root: string): PackageManagerName | undefined {
  if (existsSync(resolve(root, "bun.lock")) || existsSync(resolve(root, "bun.lockb"))) return "bun";
  if (existsSync(resolve(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(resolve(root, "yarn.lock"))) return "yarn";
  if (existsSync(resolve(root, "package-lock.json")) || existsSync(resolve(root, "npm-shrinkwrap.json"))) return "npm";
  return undefined;
}

function dependencySections(pkg: Record<string, unknown>): PackageManifestSnapshot["depSections"] {
  const sections: PackageManifestSnapshot["depSections"] = new Map();
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const) {
    const section = pkg[key];
    if (!section || typeof section !== "object") continue;
    for (const [alias, spec] of Object.entries(section)) {
      if (!alias) continue;
      if (!sections.has(alias)) sections.set(alias, key);
      // "http": "npm:request@2" also installs the package named request.
      const target = typeof spec === "string" && /^npm:((?:@[^/@]+\/)?[^@]+)/.exec(spec)?.[1];
      if (target && !sections.has(target)) sections.set(target, key);
    }
  }
  return sections;
}

const MANIFEST_FIELD_KEYS = [
  "packageManager",
  "bin",
  "exports",
  "main",
  "module",
  "types",
  "private",
  "simple-git-hooks",
  "name",
] as const;

function collectManifestFields(pkg: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of MANIFEST_FIELD_KEYS) {
    if (key in pkg) fields[key] = pkg[key];
  }
  return fields;
}

function collectScripts(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function readPackageManifestSnapshot(root: string): PackageManifestSnapshot {
  const pkgPath = resolve(root, "package.json");
  if (!lstatSync(pkgPath, { throwIfNoEntry: false })?.isFile()) {
    return { exists: false, path: pkgPath, manager: managerFromLockfile(root), deps: new Set(), depSections: new Map() };
  }
  try {
    const raw = readText(pkgPath);
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    const depSections = dependencySections(pkg);
    return {
      exists: true,
      path: pkgPath,
      raw,
      indent: raw.match(/\n([ \t]+)"/)?.[1] ?? "  ",
      manager: managerFromField(pkg.packageManager) ?? managerFromLockfile(root),
      deps: new Set(depSections.keys()),
      depSections,
      scripts: collectScripts(pkg.scripts),
      fields: collectManifestFields(pkg),
    };
  } catch {
    return { exists: true, path: pkgPath, manager: managerFromLockfile(root), deps: new Set(), depSections: new Map() };
  }
}

/** True when the root looks like a monorepo — skip @manypkg otherwise (large repos). */
export function looksLikeMonorepo(root: string): boolean {
  if (existsSync(resolve(root, "pnpm-workspace.yaml"))) return true;
  if (existsSync(resolve(root, "lerna.json"))) return true;
  if (existsSync(resolve(root, "nx.json"))) return true;
  if (existsSync(resolve(root, "turbo.json"))) return true;
  try {
    const path = resolve(root, "package.json");
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    const raw = readText(path);
    const pkg = JSON.parse(raw) as { workspaces?: unknown };
    return pkg.workspaces != null;
  } catch {
    return false;
  }
}

async function listWorkspacePackages(root: string, skipDirs: string[] = []): Promise<WorkspaceInfo> {
  if (!looksLikeMonorepo(root)) return { packages: [], tool: "root" };
  try {
    const { DEFAULT_TOOLS } = await import("@manypkg/find-root");
    const own = JSON.parse(readPackageManifestSnapshot(root).raw || "null") as { workspaces?: unknown } | null;
    const npm = stringList(own?.workspaces);
    const pnpm = pnpmWorkspacePatterns(resolve(root, "pnpm-workspace.yaml"));
    // Use Manypkg's tool order, but only look for declarations at this scan root.
    const matches = await Promise.all(DEFAULT_TOOLS.map(async (tool) => {
      if (tool.type === "pnpm") return pnpm ? tool : undefined;
      if (tool.type === "npm") return npm && existsSync(resolve(root, "package-lock.json")) ? tool : undefined;
      return await tool.isMonorepoRoot(root) ? tool : undefined;
    }));
    const workspaceTool = matches.find(Boolean) ?? (npm ? DEFAULT_TOOLS.find((tool) => tool.type === "npm") : undefined);
    if (!workspaceTool) return { packages: [], tool: "root" };
    const physicalRoot = realpathSync(root);
    // npm and pnpm use directory globs. Use Manypkg's glob options and inspect
    // member paths before touching their manifests. Rules read each member later.
    const patterns = workspaceTool.type === "pnpm" ? pnpm : workspaceTool.type === "npm" ? npm : undefined;
    const dirs = patterns ? await walkGlob(patterns.filter((p) => {
      const path = p.replace(/^!+/, "");
      return !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
    }), { cwd: root, onlyDirectories: true, followSymbolicLinks: false, ignore: ["**/node_modules"], expandDirectories: false })
      : (await workspaceTool.getPackages(root)).packages.map((p) => p.relativeDir);
    const packages = dirs
      .map((dir) => relative(root, resolve(root, dir)).split(sep).join("/"))
      // `packages: ['../*']` lists projects outside the root: not this repository's to lint.
      .filter((rel) => Boolean(rel) && rel !== "." && !rel.startsWith("../") && !rel.startsWith("/"))
      .filter((rel) => !skipDirs.some((dir) => rel === dir || rel.startsWith(dir + "/")))
      .filter((rel) => physicallyInside(physicalRoot, resolve(root, rel)))
      .filter((rel) => lstatSync(resolve(root, rel, "package.json"), { throwIfNoEntry: false })?.isFile())
      .sort();
    return { packages, tool: workspaceTool.type };
  } catch {
    return { packages: [], tool: "root" };
  }
}

/** A parent lock belongs to this project only when its workspace declares the project. */
export async function enclosingWorkspace(root: string): Promise<string | undefined> {
  if (existsSync(join(root, ".git"))) return undefined;
  const physicalRoot = realpathSync(root);
  for (let dir = physicalRoot; dirname(dir) !== dir && !existsSync(join(dir, ".git"));) {
    dir = dirname(dir);
    if (!looksLikeMonorepo(dir)) continue;
    const { packages, tool } = await listWorkspacePackages(dir);
    if (tool === "root") {
      if (existsSync(join(dir, "pnpm-workspace.yaml"))) return undefined;
      continue;
    }
    const member = relative(dir, physicalRoot).split(sep).join("/");
    return packages.includes(member) ? dir : undefined;
  }
}

/** A path relative to the root, with `/`. A backslash is a separator only on Windows; elsewhere `a\\b` is one name. */
function normalizeRel(rel: string): string {
  return (sep === "\\" ? rel.replace(/\\/g, "/") : rel).replace(/^\.\//, "").replace(/\/+$/, "") || ".";
}

function toAbs(root: string, relOrAbs: string): string {
  if (relOrAbs === "." || relOrAbs === "") return root;
  if (resolve(relOrAbs) === relOrAbs || /^[A-Za-z]:[\\/]/.test(relOrAbs)) return resolve(relOrAbs);
  return resolve(root, relOrAbs);
}

function buildMatchers(root: string, byRel: Map<string, VfsEntry>, byAbs: Map<string, VfsEntry>) {
  const lookup = (abs: string) => byAbs.get(abs) ?? byRel.get(normalizeRel(toDisplayPath(abs, root)));
  const exists = (path: string) => {
    const abs = toAbs(root, path);
    return abs === root || lookup(abs) !== undefined;
  };
  const isDirectory = (path: string) => {
    const abs = toAbs(root, path);
    return abs === root || lookup(abs)?.isDir === true;
  };

  const children = Map.groupBy(byRel.values(), ({ relPath }) => {
    const slash = relPath.lastIndexOf("/");
    return slash < 0 ? "." : relPath.slice(0, slash);
  });
  const sorted = new Set<string>();
  const listDir = (path: string): VfsEntry[] => {
    const key = normalizeRel(toDisplayPath(toAbs(root, path), root));
    const list = children.get(key);
    if (!list) return [];
    if (!sorted.has(key)) {
      list.sort((a, b) => a.name.localeCompare(b.name));
      sorted.add(key);
    }
    return list;
  };

  // Prefix globs can skip unrelated top-level branches. Ordinary lint runs never need this index.
  let branches: Map<string, VfsEntry[]> | undefined;
  function branch(name: string) {
    branches ??= Map.groupBy(byRel.values(), ({ relPath }) => {
      const slash = relPath.indexOf("/");
      return slash < 0 ? relPath : relPath.slice(0, slash);
    });
    return branches.get(name) ?? [];
  }

  /** Memoize glob results — validators often re-query the same patterns. */
  const matchCache = new Map<string, string[]>();

  const match = (pattern: string | string[], opts?: { cwd?: string; onlyFiles?: boolean }): string[] => {
    const patterns = (Array.isArray(pattern) ? pattern : [pattern]).map((p) =>
      p.replace(/\{([^}]+)\}/g, (_m, content: string) => `{${content.replace(/,\s+/g, ",")}}`)
    );
    const cacheKey = JSON.stringify([opts?.cwd ?? "", opts?.onlyFiles ?? true, patterns]);
    const cached = matchCache.get(cacheKey);
    if (cached) return cached;
    const cwdAbs = opts?.cwd ? toAbs(root, opts.cwd) : root;
    const cwdRel = cwdAbs === root ? "" : normalizeRel(toDisplayPath(cwdAbs, root));
    const onlyFiles = opts?.onlyFiles ?? true;
    const results: string[] = [];

    for (const pat of patterns) {
      // Exact path (no glob chars)
      if (!/[*?{}[\]]/.test(pat) && !pat.includes("**")) {
        const targetRel = cwdRel ? normalizeRel(join(cwdRel, pat).split(sep).join("/")) : normalizeRel(pat);
        const entry = byRel.get(targetRel);
        if (entry && (!onlyFiles || !entry.isDir)) {
          results.push(entry.absPath);
        }
        continue;
      }

      // Relative to cwd: strip directory prefix when matching within a subdir
      let matchPat = pat;
      if (cwdRel && matchPat.startsWith(cwdRel + "/")) {
        matchPat = matchPat.slice(cwdRel.length + 1);
      } else if (cwdRel && matchPat.startsWith("./" + cwdRel + "/")) {
        matchPat = matchPat.slice(("./" + cwdRel + "/").length);
      }

      // Do NOT enable bash mode — it makes `*.md` match nested paths like bash globstar.
      // Keep tinyglobby-compatible semantics: `*` does not cross `/`, only `**` does.
      const normalizedPat = matchPat.replace(/^\.\//, "");
      const isMatch = picomatch(normalizedPat, { dot: true, flags: "s" });
      const direct = !normalizedPat.includes("/") && !normalizedPat.includes("**");
      const base = cwdRel ? cwdRel + "/" : "";
      // A literal directory prefix selects descendants. Leave extglobs and escapes to picomatch.
      const prefix = direct ? "" : /^(?:[\w. -]+\/)+/.exec(normalizedPat)?.[0] ?? "";
      const scope = base + prefix;
      const first = scope.split("/", 1)[0];
      const entries = direct ? listDir(cwdAbs) : first ? branch(first) : byRel.values();
      for (const entry of entries) {
        if ((onlyFiles && entry.isDir) || !entry.relPath.startsWith(scope)) continue;
        if (isMatch(entry.relPath.slice(base.length))) results.push(entry.absPath);
      }
    }

    const unique = Array.from(new Set(results));
    matchCache.set(cacheKey, unique);
    return unique;
  };

  return { exists, isDirectory, listDir, childrenOf: listDir, match };
}

export type BuildSnapshotOptions = {
  root: string;
  /** Directories, relative to root, left out entirely: repositories checked on their own. */
  skipDirs?: string[];
  /** When true, only scan the root directory (non-recursive). */
  rootOnly?: boolean;
  /** When set, only scan these relative directories (plus root). */
  relevantDirs?: Set<string>;
  gitIndex?: Tracked;
  gitRoot?: string;
  /** Start the index-only check while the working tree is being walked. */
  findConflicts?: boolean;
};

/** A selected path and its descendants. Root files supply project context. */
export function inScanScope(path: string, relevantDirs?: ReadonlySet<string>): boolean {
  if (!relevantDirs?.size || !path.includes("/")) return true;
  for (const dir of relevantDirs) {
    if (dir !== "." && (path === dir || path.startsWith(dir + "/"))) return true;
  }
  return false;
}

export const PROJECT_RUNTIME_FILES = [
  ".nvmrc", ".node-version", ".python-version", ".ruby-version", ".go-version", ".tool-versions",
  "global.json", "pyproject.toml", "requirements.txt", "Pipfile",
];
export const PROJECT_CONTEXT_FILES = ["package.json", ...LOCKFILES, ...PROJECT_RUNTIME_FILES];

export function ancestorDirs(scope?: ReadonlySet<string>): Set<string> {
  const dirs = new Set<string>();
  for (const path of scope ?? []) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const dir = path.slice(0, end);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  return dirs;
}

function physicallyInside(physicalRoot: string, path: string): boolean {
  try {
    const rel = relative(physicalRoot, realpathSync(path));
    return Boolean(rel) && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  } catch {
    return false;
  }
}

/**
 * Single-pass workspace snapshot: VFS index + package.json + monorepo packages.
 * All subsequent rule evaluation should use this instead of hitting the disk.
 */
export async function buildWorkspaceSnapshot(opts: BuildSnapshotOptions): Promise<WorkspaceSnapshot> {
  const { root, rootOnly, relevantDirs } = opts;
  const physicalRoot = realpathSync(root);
  const contains = (path: string) => physicallyInside(physicalRoot, path);
  const ignoreSettings = repositoryIgnoreSettings(opts.gitRoot ?? root);
  // A glob pattern matches its own syntax: a folder named `a[1]` must not become a character class.
  const literalDir = (dir: string) => normalizeRel(dir).replace(/[\\*?[\]{}()!]/g, "\\$&");
  const skip = (opts.skipDirs ?? []).map((dir) => `${literalDir(dir)}/**`);

  const walkIgnore = [...HARD_DIRS].map((name) => `**/${name}/**`).concat(skip);
  const selected = [...(relevantDirs ?? [])].map(literalDir).filter((dir) => dir !== ".");
  const globPattern = ["*", ...selected.flatMap((dir) => [dir, `${dir}/**/*`]),
    ...[...ancestorDirs(relevantDirs)].flatMap((dir) => PROJECT_CONTEXT_FILES.map((file) => literalDir(`${dir}/${file}`)))];
  const shallow = Boolean(rootOnly || relevantDirs?.size);
  // Git reads index blobs independently of the working-tree walk.
  const index = rootOnly ? undefined : opts.gitIndex ?? gitTracked(root);
  const checkout = !shallow ? index : undefined;
  const conflicts = opts.gitIndex?.conflicts ?? (checkout && opts.findConflicts ? indexedConflictMarkers(root) : undefined);
  const globOptions = { cwd: root, dot: true, ignore: walkIgnore, followSymbolicLinks: false } as const;
  const entries = shallow
    ? Promise.all([
        loadGitIgnorePatterns(root, { rootOnly: Boolean(rootOnly) && !relevantDirs?.size, skip }),
        walkGlob(globPattern, globOptions),
        walkGlob(rootOnly ? "*" : globPattern, { ...globOptions, onlyDirectories: true }),
      ]).then(([patterns, files, dirs]) => ({ patterns, files, dirs, free: undefined }))
    : { ...walkTree(root, opts.skipDirs ?? [], ignoreSettings.ignoreCase), dirs: [] };
  const [{ patterns, files: fileMatches, dirs: dirMatches, free }, workspace] = await Promise.all([
    entries, listWorkspacePackages(root, opts.skipDirs),
  ]);
  const safePatterns = shallow ? patterns.filter(supportedIgnore) : patterns;
  const gitignore = gitignoreMatcher(safePatterns, ignoreSettings.ignoreCase);
  // What git tracks is committed, whatever .gitignore says: a force-added file counts.
  const tracked = index?.files;
  const trackedDirs = new Set<string>();
  for (const rel of tracked ?? []) {
    for (let end = rel.lastIndexOf("/"); end > 0; end = rel.lastIndexOf("/", end - 1)) {
      const dir = rel.slice(0, end);
      if (trackedDirs.has(dir)) break; // Its ancestors were inserted with it.
      trackedDirs.add(dir);
    }
  }
  // This machine's own excludes (.git/info/exclude, core.excludesFile) hide untracked files, as in `git status`;
  // they never make a committed file "ignored": that is the repository's .gitignore alone.
  // One list in git's order, so a `!` in .gitignore takes back what info/exclude hides.
  const personal = opts.gitIndex ? [] : ignoreSettings.patterns;
  const untracked = personal.length ? gitignoreMatcher([...personal, ...safePatterns], ignoreSettings.ignoreCase) : gitignore;
  const ig = { ignores: (rel: string) => !(tracked?.has(rel) || trackedDirs.has(rel)) && untracked.ignores(rel) };
  const ignoredTracked = new Map<string, string[]>();
  for (const rel of tracked ?? []) {
    if (!inScanScope(rel, relevantDirs) || !gitignore.ignores(rel)) continue;
    // A directory's own .gitignore, or an empty placeholder, keeps the directory and commits nothing.
    if (rel === ".gitignore" || rel.endsWith("/.gitignore") || index?.emptyFiles?.has(rel)) continue;
    let at = rel;
    for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) {
      if (gitignore.ignores(`${rel.slice(0, i)}/`)) {
        at = `${rel.slice(0, i)}/`;
        break;
      }
    }
    const group = ignoredTracked.get(at);
    if (group) group.push(rel);
    else ignoredTracked.set(at, [rel]);
  }
  const byDir = new Map<string, string[]>();
  for (const at of ignoredTracked.keys()) {
    if (at.endsWith("/") || !at.includes("/")) continue;
    const dir = `${at.slice(0, at.lastIndexOf("/"))}/`;
    const group = byDir.get(dir);
    if (group) group.push(at);
    else byDir.set(dir, [at]);
  }
  for (const [dir, files] of byDir) {
    if (files.length < 2 || ignoredTracked.has(dir)) continue;
    for (const f of files) ignoredTracked.delete(f);
    ignoredTracked.set(dir, files);
  }

  const byRel = new Map<string, VfsEntry>();
  const ensureDir = (absPath: string, relPath: string) => {
    if (!ig.ignores(relPath)) byRel.set(relPath, { absPath, relPath, isDir: true, size: 0, name: basename(absPath) });
  };
  const addFile = (relPath: string) => {
    if (byRel.has(relPath) || ig.ignores(relPath)) return;
    const absPath = resolve(root, relPath);
    byRel.set(relPath, { absPath, relPath, isDir: false, size: 0, name: basename(absPath), stagedBlob: index?.blobs?.get(relPath) });
    for (let i = relPath.lastIndexOf("/"); i > 0; i = relPath.lastIndexOf("/", i - 1)) {
      const parent = relPath.slice(0, i);
      if (byRel.has(parent) || ig.ignores(parent)) break;
      ensureDir(resolve(root, parent), parent);
    }
  };

  for (const raw of dirMatches) {
    const abs = resolve(root, raw);
    const rel = normalizeRel(toDisplayPath(abs, root));
    if (inScanScope(rel + "/", relevantDirs)) ensureDir(abs, rel);
  }
  for (const rel of fileMatches) addFile(rel);
  // Tracked files the walk skipped: under node_modules/, dist/ or build/ (never walked, for speed).
  for (const rel of tracked ?? []) {
    if (byRel.has(rel) || !inScanScope(rel, relevantDirs)) continue;
    const abs = resolve(root, rel);
    if (contains(abs)) addFile(rel);
  }
  // Tracked symlinks pointing inside the repository: tools read through them (CLAUDE.md -> AGENTS.md,
  // .cursor/rules -> ../agents/rules), so chous does too. Anything else (/, ~, a device) is never followed.
  if (index?.links.size) {
    for (const rel of index.links) {
      if (!inScanScope(rel, relevantDirs)) continue;
      const abs = resolve(root, rel);
      let real: string;
      try {
        real = realpathSync(abs);
      } catch {
        continue; // dangling
      }
      if (!contains(real)) continue;
      const stat = statSync(real);
      if (stat.isFile()) addFile(rel);
      else if (stat.isDirectory()) {
        const inside = await walkGlob("**/*", { cwd: real, dot: true, onlyFiles: true, ignore: walkIgnore, followSymbolicLinks: false });
        for (const file of inside) addFile(`${rel}/${file}`);
      }
    }
  }

  for (const pkg of workspace.packages) {
    if (!inScanScope(pkg + "/", relevantDirs)) continue;
    const pkgAbs = resolve(root, pkg);
    if (!byRel.has(pkg) && existsSync(pkgAbs)) ensureDir(pkgAbs, normalizeRel(pkg));
    if (!shallow) continue;
    const pattern = `${literalDir(pkg)}/*`;
    try {
      for (const rel of await walkGlob(pattern, globOptions)) addFile(rel);
      for (const rel of await walkGlob(pattern, { ...globOptions, onlyDirectories: true })) {
        ensureDir(resolve(root, rel), normalizeRel(rel));
      }
    } catch { /* package disappeared during the scan */ }
  }

  // A deep scan needs ancestor attributes even when those files are outside its report scope.
  const ancestorAttributes = new Set<string>();
  for (const dir of relevantDirs ?? []) {
    for (let end = dir.lastIndexOf("/"); end > 0; end = dir.lastIndexOf("/", end - 1)) {
      const rel = dir.slice(0, end) + "/.gitattributes";
      if (!ancestorAttributes.has(rel) && contains(resolve(root, rel))) ancestorAttributes.add(rel);
    }
  }
  const snapshot = snapshotFrom(root, byRel, {
    workspace, ig, notOurs: notOursOf(byRel, root, ancestorAttributes), manifest: readPackageManifestSnapshot(root),
    tracked,
    ...(checkout ? { checkout: {
      longPaths: checkout.longPaths,
      undeclaredSubmodules: undeclaredSubmodules(opts.gitRoot ?? root, checkout),
    } } : {}),
    ignoredTracked: [...ignoredTracked].sort(([a], [b]) => a.localeCompare(b)).map(([path, files]) => ({ path, files: files.sort() })),
  });
  if (free) artifactFree.set(snapshot, free);
  if (conflicts) indexConflicts.set(snapshot, conflicts);
  return snapshot;
}

/** Partition the root walk once, keeping its entry order inside each project (including nested projects). */
export function* projectSnapshots(parent: WorkspaceSnapshot, dirs: Iterable<string>): Generator<[string, WorkspaceSnapshot]> {
  const projects = new Map<string, Map<string, VfsEntry>>();
  for (const dir of dirs) projects.set(dir, new Map());
  if (!projects.size) return;
  for (const entry of parent.byRel.values()) {
    const path = entry.relPath;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const entries = projects.get(path.slice(0, i));
      if (!entries) continue;
      const relPath = path.slice(i + 1);
      entries.set(relPath, { ...entry, relPath });
    }
  }
  for (const [dir, entries] of projects) {
    const root = resolve(parent.root, dir);
    const snapshot = snapshotFrom(root, entries, {
      ig: { ignores: (rel) => parent.ig.ignores(dir + "/" + rel) },
      notOurs: { test: (rel) => parent.notOurs.test(dir + "/" + rel) },
      manifest: readPackageManifestSnapshot(root),
      workspace: { packages: [], tool: "root" },
    });
    const free = artifactFree.get(parent);
    if (free) artifactFree.set(snapshot, free);
    yield [dir, snapshot];
  }
}

/**
 * In-memory snapshot for unit tests.
 * `tree` maps relative paths to either `"file"` / file content, or nested objects for dirs.
 */
export function createMemorySnapshot(
  root: string,
  tree: Record<string, string | "file" | "dir" | Record<string, unknown>>,
  opts?: { manifest?: Partial<PackageManifestSnapshot>; workspace?: WorkspaceInfo },
): WorkspaceSnapshot {
  const byRel = new Map<string, VfsEntry>();
  function walk(prefix: string, node: Record<string, unknown>) {
    for (const [name, value] of Object.entries(node)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const abs = resolve(root, rel);
      if (value === "dir" || (typeof value === "object" && value !== null && value !== undefined)) {
        const entry: VfsEntry = { absPath: abs, relPath: rel, isDir: true, size: 0, name };
        byRel.set(rel, entry);
        if (typeof value === "object" && value !== null) {
          walk(rel, value as Record<string, unknown>);
        }
      } else {
        const content = typeof value === "string" && value !== "file" ? value : "";
        const entry: VfsEntry = { absPath: abs, relPath: rel, isDir: false, size: content.length, name };
        byRel.set(rel, entry);
      }
    }
  }

  walk("", tree as Record<string, unknown>);

  const ig = ignore();
  const baseManifest = readPackageManifestSnapshot(root);
  const manifest: PackageManifestSnapshot = {
    ...baseManifest,
    ...opts?.manifest,
    deps: opts?.manifest?.deps ?? baseManifest.deps,
    depSections: opts?.manifest?.depSections ?? baseManifest.depSections,
    path: opts?.manifest?.path ?? resolve(root, "package.json"),
  };

  return snapshotFrom(root, byRel, {
    ig, notOurs: notOursOf(byRel), manifest, workspace: opts?.workspace ?? { packages: [], tool: "root" },
  });
}

function snapshotFrom(
  root: string, byRel: Map<string, VfsEntry>,
  project: Pick<WorkspaceSnapshot, "ig" | "notOurs" | "manifest" | "workspace" | "ignoredTracked" | "tracked" | "checkout">,
): WorkspaceSnapshot {
  const byAbs = new Map<string, VfsEntry>();
  let fileCount = 0;
  for (const entry of byRel.values()) {
    byAbs.set(entry.absPath, entry);
    if (!entry.isDir) fileCount++;
  }
  return { root, byRel, byAbs, visibleAbs: new Set(byAbs.keys()), fileCount, ...project, ...buildMatchers(root, byRel, byAbs) };
}
