import { lstatSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DeprecatedRule, DepsRule } from "../../types";
import { readText } from "../../fsutil";
import { parseNpmLock, parsePnpmLock, type ProjectLock, type Locked } from "../../vfs/lockfile";
import { DEPRECATED } from "../../taste/deps";
import { FACT_EOL } from "../../facts";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";
import { npmSpec } from "../../vfs/npm-spec";
import { readManifest } from "./manifest";
import type { PackageManifestSnapshot } from "../../vfs/snapshot";
import { pnpmCatalogs } from "../../vfs/workspace-patterns";

/** `name` or a scope wildcard such as `@scope/*`. */
export function depMatches(pattern: string, name: string): boolean {
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return name.startsWith(prefix) && name.length > prefix.length;
  }
  return name === pattern;
}

function safeLabel(label: string): string {
  return label.replaceAll("/", "∕");
}

const registryNames = new WeakMap<PackageManifestSnapshot, ReadonlySet<string>>();

function registryDependencies(manifest: PackageManifestSnapshot, context: RuleValidatorContext): ReadonlySet<string> {
  const cached = registryNames.get(manifest);
  if (cached) return cached;
  const names = new Set<string>();
  const pkg = readManifest(manifest.path, manifest.raw);
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const section = pkg?.[key];
    if (!section || typeof section !== "object") continue;
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec !== "string" || (!spec.startsWith("npm:") && !spec.startsWith("catalog:")
        && !DEPRECATED.some(({ names }) => names.some((pattern) => depMatches(pattern, name))))) continue;
      const request = dependencySpec(context, name, spec);
      const target = request?.type === "alias" ? request.subSpec?.name : request?.registry ? name : undefined;
      if (target) names.add(target);
    }
  }
  registryNames.set(manifest, names);
  return names;
}

/** Dependencies their authors ended, or the platform replaced, with what to use instead. */
export function checkDeps(rule: DepsRule, context: RuleValidatorContext): void {
  const manifest = context.snapshot.manifest;

  for (const pattern of rule.names) {
    for (const name of [...registryDependencies(manifest, context)].filter((dep) => depMatches(pattern, dep)).sort()) {
      context.rawIssues.push(issueFromRule(rule, {
        path: `${manifest.path}#forbidden:${name}`,
        displayPath: "package.json",
        label: safeLabel(name),
        message: { key: "issue.deps.obsolete", params: { name, why: { t: rule.reason! }, use: rule.use } },
        // The authors' own words are in the message already.
        reason: false,
      }));
    }
  }
}

/** What the project's lockfile recorded, read once per lockfile per scan. */
const LOCKFILES = ["pnpm-lock.yaml", "npm-shrinkwrap.json", "package-lock.json"];

/**
 * The project's direct dependencies as its lockfile has them: the lockfile in
 * the project's directory or its discovered workspace root, and only one
 * that lists this project.
 */
export function lockedDependencies(root: string, lockfiles: Map<string, ProjectLock>, workspaceRoot?: string): Map<string, Locked> | undefined {
  const project = resolve(root);
  for (const dir of new Set([project, resolve(workspaceRoot ?? root)])) {
    for (const name of LOCKFILES) {
      const path = join(dir, name);
      const stamp = lstatSync(path, { throwIfNoEntry: false });
      if (!stamp?.isFile()) continue;
      const key = `${path}\u0000${stamp.size}\u0000${stamp.mtimeMs}`;
      let lookup = lockfiles.get(key);
      if (!lookup) {
        const text = readText(path, 128 * 1024 * 1024);
        lookup = name === "pnpm-lock.yaml" ? parsePnpmLock(text) : parseNpmLock(text);
        lockfiles.set(key, lookup);
      }
      if (dir === project) return lookup(".");
      // The member and workspace can name the same filesystem through different aliases.
      const importer = relative(realpathSync.native(dir), realpathSync.native(project));
      return lookup(importer.split(sep).join("/") || ".");
    }
  }
  return undefined;
}

/** Packages chous already knows with a replacement (src/facts/packages/npm.ts) or by their end-of-life schedule. */
const KNOWN = new Set(DEPRECATED.flatMap((d) => d.names));
const SCHEDULED = new Set(FACT_EOL.flatMap((e) => (e.dep ? [e.dep] : [])));
const catalogsByScan = new WeakMap<Map<string, ProjectLock>, Map<string, ReturnType<typeof pnpmCatalogs>>>();

function catalogSpecifier(context: RuleValidatorContext, name: string, spec: string): unknown {
  const dir = context.workspaceRoot ?? context.root;
  const byRoot = catalogsByScan.get(context.lockfiles) ?? new Map();
  if (!catalogsByScan.has(context.lockfiles)) catalogsByScan.set(context.lockfiles, byRoot);
  const current = byRoot.get(dir) ?? pnpmCatalogs(join(dir, "pnpm-workspace.yaml"));
  byRoot.set(dir, current);
  return current(spec.slice(8) || "default", name);
}

export function dependencySpec(context: RuleValidatorContext, name: string, spec: string) {
  const value = spec.startsWith("catalog:") ? catalogSpecifier(context, name, spec) : spec;
  return typeof value === "string" ? npmSpec(name, value) : undefined;
}

export function matchesLockedSpec(context: RuleValidatorContext, name: string, spec: string, locked: Locked | undefined): locked is Locked {
  return locked?.specifier === spec && (!spec.startsWith("catalog:")
    || (Boolean(locked.catalog) && catalogSpecifier(context, name, spec) === locked.catalog?.specifier));
}

/** Direct dependencies whose authors set a deprecation on the npm registry, in their own words. */
export function checkDeprecated(rule: DeprecatedRule, context: RuleValidatorContext): void {
  const manifest = context.snapshot.manifest;
  if (!manifest.exists) return;
  const pkg = readManifest(manifest.path, manifest.raw);
  const specs = {
    ...pkg?.peerDependencies as object,
    ...pkg?.devDependencies as object,
    ...pkg?.dependencies as object,
    ...pkg?.optionalDependencies as object,
  } as Record<string, unknown>;
  const locked = lockedDependencies(context.root, context.lockfiles, context.workspaceRoot);

  for (const [name, entry] of [...(locked ?? [])].sort(([a], [b]) => a.localeCompare(b))) {
    const { version, deprecated, catalog } = entry;
    const spec = specs[name];
    if (!deprecated || typeof spec !== "string" || !matchesLockedSpec(context, name, spec, entry)) continue;
    const request = dependencySpec(context, name, spec);
    const target = request?.type === "alias" ? request.subSpec?.name : request?.registry ? name : undefined;
    if (catalog && (target !== catalog.target || npmSpec(catalog.target, version)?.type !== "version")) continue;
    if (!target || KNOWN.has(target) || SCHEDULED.has(target)) continue;

    context.rawIssues.push(issueFromRule(rule, {
      path: `${manifest.path}#deprecated:${name}`,
      displayPath: "package.json",
      label: safeLabel(name),
      // The lockfile is untrusted: a person's report quotes 300 characters; --json keeps the author's words whole.
      message: { key: "issue.deps.deprecated", params: { name, version, message: deprecated.slice(0, 300) } },
      details: { message: deprecated },
    }));
  }
}
