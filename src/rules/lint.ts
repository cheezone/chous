import { relative, sep } from "node:path";
import type { Issue, LintResult, Rule } from "../types";
import { ancestorDirs, buildWorkspaceSnapshot, enclosingWorkspace, inScanScope, projectSnapshots, PROJECT_RUNTIME_FILES, type BuildSnapshotOptions, type WorkspaceSnapshot } from "../vfs/snapshot";
import { resolveTaste } from "../taste";
import { IN_TESTS, LOCKFILES } from "../taste/js";
import type { ProjectLock } from "../vfs/lockfile";
import { validate } from "./validators";
import type { RuleValidatorContext } from "./validators/types";
import { readManifest, workspacesField } from "./validators/manifest";
import { visible } from "./report";
import { noteScanError } from "../scan-errors";

/** Validate one root (the repo, or one workspace package) against its rules. */
async function checkRoot(root: string, rules: Rule[], snapshot: WorkspaceSnapshot, lockfiles: Map<string, ProjectLock>, opts: Pick<RuleValidatorContext, "today" | "workspaceRoot" | "workspaceBoundary" | "runtimeFiles" | "perFileContracts">): Promise<Issue[]> {
  const context: RuleValidatorContext = { root, snapshot, rawIssues: [], lockfiles, ...opts };
  for (const rule of rules) {
    try {
      const pending = validate(rule, context);
      if (pending) await pending;
    } catch (error) {
      // One check failing on a strange file must not take the others down; say so, and go on.
      noteScanError(root, error);
      process.stderr.write(`chous: the ${rule.kind} check stopped on ${visible(root)}: ${visible(error instanceof Error ? error.message : String(error))}\n`);
    }
  }

  // Drop findings on gitignored paths and exact duplicates.
  const seen = new Set<string>();
  return context.rawIssues.filter((issue) => {
    // `path#contract` marks a finding about a file; a `#` may also be part of a real name (`foo#bar/`).
    const full = relative(root, issue.path).split(sep).join("/");
    const hash = issue.path.lastIndexOf("#");
    const rel = snapshot.byRel.has(full) || hash < 0 ? full : relative(root, issue.path.slice(0, hash)).split(sep).join("/");
    if (rel && !rel.startsWith("..") && snapshot.ig.ignores(rel)) return false;
    const key = issueKey(issue);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Lint a project: taste → snapshot → validate. In a monorepo every workspace
 * package is linted as its own project with its own taste.
 */
export async function lintWorkspace(opts: {
  root: string;
  relevantDirs?: Set<string>;
  gitIndex?: BuildSnapshotOptions["gitIndex"];
  /** Original repository when scanning one side of a Git comparison. */
  gitRoot?: string;
  workspaceBoundary?: string;
  /** YYYY-MM-DD; defaults to today. End-of-life checks compare against it. */
  today?: string;
  /** Directories, relative to root, left out: repositories checked on their own. */
  skipDirs?: string[];
}): Promise<LintResult> {
  const startTime = performance.now();
  const { root, relevantDirs, today } = opts;
  const snapshot = await buildWorkspaceSnapshot({ root, relevantDirs, skipDirs: opts.skipDirs, gitIndex: opts.gitIndex, gitRoot: opts.gitRoot, findConflicts: true });
  // A pnpm-workspace.yaml may only hold settings; packages make it a monorepo.
  const monorepo = snapshot.workspace.packages.length > 0 ||
    (snapshot.byRel.has("pnpm-workspace.yaml") && workspacesField(readManifest(snapshot.manifest.path, snapshot.manifest.raw)?.workspaces) !== undefined);
  const taste = resolveTaste(root, { monorepo });
  const lockfiles = new Map<string, ProjectLock>();
  const workspaceRoot = !opts.gitIndex && !monorepo && snapshot.manifest.exists
    ? await enclosingWorkspace(root) : undefined;
  const ancestors = ancestorDirs(relevantDirs);
  const governing = new Set<string>();
  const inheritedRuntimes = new Map<string, Set<string>>();
  for (const selected of relevantDirs ?? []) {
    if (selected === ".") continue;
    const runtimeFiles = new Set(PROJECT_RUNTIME_FILES);
    let needManifest = true;
    for (let dir = selected;;) {
      const base = dir === "." ? "" : dir + "/";
      if (needManifest && snapshot.byRel.has(base + "package.json")) {
        needManifest = false;
        if (ancestors.has(dir)) governing.add(dir);
      }
      for (const file of runtimeFiles) {
        if (!snapshot.byRel.has(base + file)) continue;
        runtimeFiles.delete(file);
        if (ancestors.has(dir)) governing.add(dir);
        const inherited = inheritedRuntimes.get(dir) ?? new Set<string>();
        inherited.add(file);
        inheritedRuntimes.set(dir, inherited);
      }
      if (dir === ".") break;
      const slash = dir.lastIndexOf("/");
      dir = slash < 0 ? "." : dir.slice(0, slash);
    }
  }
  const empty = new Set<string>();
  const perFileContracts = opts.gitRoot !== undefined;
  const issues = await checkRoot(root, taste.rules, snapshot, lockfiles, {
    today, workspaceRoot, workspaceBoundary: opts.workspaceBoundary, perFileContracts,
    ...(opts.workspaceBoundary ? { runtimeFiles: inheritedRuntimes.get(".") ?? empty } : {}),
  });
  const seen = new Set(issues.map(issueKey));
  // Projects of their own inside the repository, outside the workspace: a package.json with its own lockfile.
  const packages = snapshot.workspace.packages;
  const nested = [...snapshot.byRel.values()]
    .filter((e) => !e.isDir && e.name === "package.json" && e.relPath.includes("/") && !snapshot.notOurs.test(e.relPath) && !IN_TESTS.test(e.relPath))
    .map((e) => e.relPath.slice(0, e.relPath.lastIndexOf("/")))
    .filter((dir) => LOCKFILES.some((lock) => snapshot.byRel.has(`${dir}/${lock}`)))
    .filter((dir) => !packages.some((p) => dir === p || dir.startsWith(`${p}/`)));
  const workspaceDirs = new Set(packages.filter((p) => !snapshot.notOurs.test(p + "/") && (governing.has(p) || inScanScope(p + "/", relevantDirs))));
  const contexts = [...governing].filter((p) => !snapshot.notOurs.test(p + "/") && !IN_TESTS.test(p + "/"));
  const projects = new Set([...workspaceDirs, ...nested, ...contexts]);
  for (const [dir, project] of projectSnapshots(snapshot, projects)) {
    const options = workspaceDirs.has(dir) ? { workspacePackage: true } : { nestedProject: true };
    const projectTaste = resolveTaste(project.root, options);
    const runtimeFiles = governing.has(dir) && !inScanScope(dir + "/", relevantDirs) ? inheritedRuntimes.get(dir) ?? empty : undefined;
    for (const issue of await checkRoot(project.root, projectTaste.rules, project, lockfiles, {
      today, runtimeFiles, perFileContracts, workspaceRoot: options.workspacePackage ? root : undefined,
    })) {
      if (seen.has(issueKey(issue))) continue;
      seen.add(issueKey(issue));
      issues.push(fromProject(dir, issue));
    }
  }

  return {
    root,
    tastes: taste.ids,
    // Artifact probes can see sibling directories on disk that a scoped Git snapshot omits.
    issues: opts.gitRoot && relevantDirs
      ? issues.filter((i) => i.ruleKind !== "artifacts" || inScanScope(i.displayPath, relevantDirs))
      : issues,
    ...(monorepo ? { workspacePackages: snapshot.workspace.packages } : {}),
    fileCount: snapshot.fileCount,
    duration: Math.round(performance.now() - startTime),
  };
}

/** A path inside a package or nested project, as seen from the repository: its own root `./` is `pkg/`. */
const within = (dir: string, path: string) => (path === "./" ? `${dir}/` : `${dir}/${path}`);

/** A finding of a package or nested project, its paths as seen from the repository (the files a grouped finding lists too). */
function fromProject(dir: string, issue: Issue): Issue {
  const files = issue.details?.files;
  const details = Array.isArray(files) && files.every((f) => typeof f === "string") ? { ...issue.details, files: files.map((f: string) => within(dir, f)) } : issue.details;
  return { ...issue, displayPath: within(dir, issue.displayPath), ...(details ? { details } : {}) };
}

function issueKey(issue: Issue): string {
  return `${issue.path}:${issue.message.key}`;
}
