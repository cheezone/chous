import { readText } from "../../fsutil";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { npmSpec } from "../../vfs/npm-spec";
import { pnpmWorkspacePatterns, stringList } from "../../vfs/workspace-patterns";
import type { LockfilesRule, ManifestRule, WorkspaceRule } from "../../types";
import { LOCKFILES_BY_MANAGER } from "../../taste/js";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";

type Manifest = Record<string, unknown> & { name?: string };
const load = createRequire(import.meta.url);

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

export function readManifest(path: string, raw?: string): Manifest | undefined {
  try {
    if (raw === undefined && !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    return JSON.parse(raw ?? readText(path)) as Manifest;
  } catch {
    return undefined;
  }
}

/** A package.json field that must not exist. */
export function checkManifest(rule: ManifestRule, context: RuleValidatorContext): void {
  const { manifest } = context.snapshot;
  const pkg = manifest.exists ? readManifest(manifest.path, manifest.raw) : undefined;
  if (pkg?.[rule.field] === undefined) return;
  context.rawIssues.push(issueFromRule(rule, {
    path: `${manifest.path}#field:${rule.field}`,
    displayPath: "package.json",
    label: rule.field,
    message: { key: "issue.manifest.remove", params: { field: rule.field, reason: { t: rule.reason! } } },
    reason: false,
  }));
}

export function checkLockfiles(rule: LockfilesRule, { snapshot, rawIssues }: RuleValidatorContext): void {
  if (!snapshot.manifest.raw || !snapshot.byRel.has("package.json") || snapshot.notOurs.test("package.json")) return;
  const managers = LOCKFILES_BY_MANAGER.map((names) => names.filter((name) => {
    const entry = snapshot.byRel.get(name);
    return entry && !entry.isDir && !snapshot.notOurs.test(name);
  })).filter((files) => files.length > 0);
  if (managers.length < 2) return;
  rawIssues.push(issueFromRule(rule, {
    path: snapshot.manifest.path,
    displayPath: "package.json",
    message: { key: "issue.manifest.multipleLockfiles" },
    details: { files: managers.flat() },
  }));
}

/** package.json `workspaces`: an array, or Yarn's `{ packages: [...] }`. */
export function workspacesField(value: unknown): string[] | undefined {
  const list = Array.isArray(value) ? value : (value as { packages?: unknown } | undefined)?.packages;
  return stringList(list);
}

function sameList(a: string[], b: string[]): boolean {
  const normalize = (list: string[]) => new Set(list.map((p) => p.replace(/^\.\//, "").replace(/\/$/, "")));
  const left = normalize(a);
  const right = normalize(b);
  return left.size === right.size && [...left].every((p) => right.has(p));
}

/** `^3.4.0`, `=19.2.3`, `3.x`, `v2` → the major; ranges, tags, `link:`, `catalog:`… → undefined. */
function majorOf(name: string, spec: string): string | undefined {
  const request = npmSpec(name, spec);
  if (request?.type !== "range" && request?.type !== "version") return undefined;
  const { intersects, minVersion } = load("semver") as typeof import("semver");
  const range = request.fetchSpec;
  const first = minVersion(range);
  return first && !intersects(range, `>=${first.major + 1}.0.0-0`, { includePrerelease: true }) ? String(first.major) : undefined;
}

/** Monorepo root: one major version per dependency across packages. */
export function checkWorkspace(rule: WorkspaceRule, context: RuleValidatorContext): void {
  const { root, snapshot } = context;
  const inBoundary = (dir: string) => {
    const boundary = context.workspaceBoundary;
    return !boundary || (dir !== "." && (`${dir}/`.startsWith(boundary) || boundary.startsWith(`${dir}/`)));
  };
  const manifests: Array<{ dir: string; pkg: Manifest }> = [];
  for (const dir of [".", ...snapshot.workspace.packages.filter((p) => !context.snapshot.notOurs.test(`${p}/`))]) {
    const pkg = readManifest(resolve(root, dir, "package.json"), dir === "." ? snapshot.manifest.raw : undefined);
    if (pkg) manifests.push({ dir, pkg });
  }

  const internal = new Set(manifests.map((m) => m.pkg.name).filter((n): n is string => Boolean(n)));

  // Two members of the same workspace claiming the same name: one package, two addresses.
  // The root is not a member of the workspace's package list, so it is not compared.
  const byName = new Map<string, string[]>();
  for (const { dir, pkg } of manifests) {
    if (dir === "." || typeof pkg.name !== "string" || !pkg.name) continue;
    const files = byName.get(pkg.name) ?? [];
    files.push(`${dir}/package.json`);
    byName.set(pkg.name, files);
  }
  for (const [name, files] of byName) {
    if (files.length < 2 || !files.some((file) => inBoundary(file.slice(0, -"/package.json".length)))) continue;
    context.rawIssues.push(issueFromRule(rule, {
      path: `${snapshot.manifest.path}#name:${name}`,
      displayPath: "package.json",
      label: name,
      message: { key: "issue.workspace.duplicateNames", params: { name } },
      details: { files },
    }));
  }

  // name → major → "dir\0spec" (a set: one package may list a dependency in two fields)
  const majors = new Map<string, Map<string, Set<string>>>();

  for (const { dir, pkg } of manifests) {
    for (const field of DEP_FIELDS) {
      // Peer ranges are meant to be wide; they do not pin a version.
      if (field === "peerDependencies") continue;
      const deps = pkg[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, raw] of Object.entries(deps as Record<string, unknown>)) {
        if (internal.has(name)) continue;
        if (typeof raw !== "string") continue; // a version is a string; anything else pins nothing
        const spec = raw;
        const major = majorOf(name, spec);
        if (major === undefined) continue;
        const byMajor = majors.get(name) ?? new Map<string, Set<string>>();
        const specs = byMajor.get(major) ?? new Set<string>();
        specs.add(`${dir}\u0000${spec}`);
        byMajor.set(major, specs);
        majors.set(name, byMajor);
      }
    }
  }

  // Two workspace lists that disagree. Both may exist on purpose (npm, Yarn and
  // Bun read package.json); pnpm reads only its own and warns when they differ.
  const yamlList = pnpmWorkspacePatterns(resolve(root, "pnpm-workspace.yaml"));
  const rootPkg = manifests.find((m) => m.dir === ".")?.pkg;
  const jsonList = workspacesField(rootPkg?.workspaces);
  if (!context.workspaceBoundary && yamlList && jsonList && !sameList(yamlList, jsonList)) {
    context.rawIssues.push(issueFromRule(rule, {
      path: `${snapshot.manifest.path}#workspaces`,
      displayPath: "package.json (workspaces)",
      message: { key: "issue.workspace.listsDiffer", params: { json: jsonList.join(", "), yaml: yamlList.join(", ") } },
    }));
  }

  for (const [name, byMajor] of majors) {
    // These are requests in manifests. Root overrides can change the resolved versions.
    if (byMajor.size < 2) continue;
    // The odd ones out first: the major fewer packages are on is the one a person looks for.
    const groups = [...byMajor].sort(([a, x], [b, y]) => x.size - y.size || Number(a) - Number(b));
    const versions = groups.flatMap(([, specs]) =>
      [...specs].map((s) => {
        const [dir, spec] = s.split("\u0000") as [string, string];
        return { path: dir === "." ? "package.json" : `${dir}/package.json`, spec };
      }),
    );
    if (!versions.some(({ path }) => inBoundary(path.includes("/") ? path.slice(0, -"/package.json".length) : "."))) continue;
    context.rawIssues.push(issueFromRule(rule, {
      path: `${snapshot.manifest.path}#drift:${name}`,
      displayPath: "package.json",
      label: name,
      message: { key: "issue.workspace.drift", params: { name, majors: [...byMajor.keys()].sort((a, b) => Number(a) - Number(b)).join(", ") } },
      details: { versions },
    }));
  }
}
