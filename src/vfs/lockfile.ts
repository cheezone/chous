/**
 * What a lockfile recorded about a project's direct dependencies: the version
 * installed, and the deprecation its authors set on the npm registry, copied
 * in at install time (`npm deprecate`: "a deprecation warning to all who
 * attempt to install it"). pnpm and npm keep that sentence; Yarn and Bun do not.
 *
 * Read the selected keys line by line. Let YAML decode block scalars separately.
 */

import { createRequire } from "node:module";
import { npmSpec } from "./npm-spec";

const load = createRequire(import.meta.url);
let dependencyPath: typeof import("@pnpm/dependency-path") | undefined;
const pnpmPaths = () => dependencyPath ??= load("@pnpm/dependency-path") as typeof import("@pnpm/dependency-path");

export type Locked = { version: string; specifier?: string; deprecated?: string; catalog?: { target: string; specifier: string } };

export type ProjectLock = (importer: string) => Map<string, Locked> | undefined;

const SECTIONS = new Set(["dependencies", "devDependencies", "optionalDependencies"]);

/** `'@scope/name'` → `@scope/name`; YAML doubles a quote inside single quotes. */
function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replaceAll("''", "'");
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

/** `/vue-i18n@9.14.5(vue@3.5.12)` (lockfile 6) or `vue-i18n@9.14.5` (9) → `vue-i18n@9.14.5`. */
function packageKey(key: string): string {
  return pnpmPaths().removeSuffix(key.startsWith("/") ? key.slice(1) : key);
}

function pnpmRegistryResolution(name: string, reference: string) {
  if (/^(?:file|workspace):/.test(reference)) return undefined;
  const paths = pnpmPaths();
  const relative = paths.refToRelative(reference.startsWith("/") ? reference.slice(1) : reference, name);
  if (!relative) return undefined;
  const key = paths.removeSuffix(relative);
  const { name: target, version } = paths.parse(key);
  if (target && version) return { key, target, version };
}

function legacyPnpmLock(text: string): ProjectLock {
  try {
    const { parse } = load("yaml") as typeof import("yaml");
    type Entry = { specifier?: string; version?: string };
    const file = parse(text, { schema: "failsafe", maxAliasCount: 0 }) as Record<string, Record<string, Entry | { deprecated?: string }>>;
    const locked = new Map<string, Locked>();
    for (const section of SECTIONS) for (const [name, raw] of Object.entries(file?.[section] ?? {})) {
      const { version: resolved, specifier } = raw as Entry;
      if (typeof resolved !== "string") continue;
      const registry = pnpmRegistryResolution(name, resolved);
      if (!registry) continue;
      const { key, version } = registry;
      const entry = (file.packages?.["/" + key] ?? file.packages?.[key]) as { deprecated?: unknown } | undefined;
      locked.set(name, { version, specifier,
        ...(typeof entry?.deprecated === "string" ? { deprecated: entry.deprecated } : {}) });
    }
    return (importer) => importer === "." ? locked : undefined;
  } catch {
    return () => undefined;
  }
}

/**
 * pnpm-lock.yaml, versions 6 and 9, one or several documents (pnpm 10 puts
 * its own install in a first one). `importer` is the project's directory
 * relative to the lockfile, `.` for its own: the lockfile must list it.
 */
export function parsePnpmLock(text: string): ProjectLock {
  if (/^lockfileVersion:[ \t]+['"]?6(?:\.0)?['"]?[ \t]*\r?$/m.test(text) && !/^importers:/m.test(text)) return legacyPnpmLock(text);
  type Resolution = { specifier?: string; version?: string };
  const projects = new Map<string, Map<string, Resolution>>();
  const deprecated = new Map<string, string>();
  const catalogs = new Map<string, Map<string, string>>();
  let catalog: Map<string, string> | undefined;
  let catalogName: string | undefined;
  let section = "";
  let versions: Map<string, Resolution> | undefined;
  let inDeps = false;
  let dep: Resolution | undefined;
  let pkg: string | undefined;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) continue;
    if (!line.startsWith(" ")) {
      section = line === "---" ? "" : line;
      versions = undefined;
      pkg = undefined;
      dep = undefined;
      catalog = undefined;
      catalogName = undefined;
      continue;
    }
    if (section === "catalogs:") {
      const group = /^  (\S.*):$/.exec(line);
      const entry = /^    (\S.*):$/.exec(line);
      const spec = /^      specifier:[ \t]+(.+)$/.exec(line);
      if (group) {
        catalog = new Map();
        catalogs.set(unquote(group[1]!), catalog);
        catalogName = undefined;
      } else if (entry) {
        catalogName = unquote(entry[1]!);
      } else if (catalog && catalogName && spec) {
        catalog.set(catalogName, unquote(spec[1]!));
      }
    } else if (section === "importers:") {
      let m = /^  (\S.*):$/.exec(line);
      if (m) {
        const project = unquote(m[1]!);
        versions = projects.get(project) ?? new Map();
        projects.set(project, versions);
        inDeps = false;
        dep = undefined;
        continue;
      }
      if (!versions) continue;
      m = /^    (\w+):/.exec(line);
      if (m) {
        inDeps = SECTIONS.has(m[1]!);
        dep = undefined;
        continue;
      }
      if (!inDeps) continue;
      m = /^      (\S.*?):$/.exec(line);
      if (m) {
        dep = {};
        versions.set(unquote(m[1]!), dep);
        continue;
      }
      m = /^        (specifier|version):[ \t]+(.+)$/.exec(line);
      if (dep && m) dep[m[1] as keyof Resolution] = unquote(m[2]!);
    } else if (section === "packages:") {
      const m = /^  (\S.*):$/.exec(line);
      if (m) {
        pkg = packageKey(unquote(m[1]!));
        continue;
      }
      const d = /^    deprecated:[ \t]+(.+)$/.exec(line);
      if (!pkg || !d) continue;
      const indicator = d[1]!.trim();
      if (!/^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/.test(indicator)) {
        deprecated.set(pkg, unquote(indicator));
        continue;
      }
      const start = i + 1;
      while (i + 1 < lines.length && (/^ {5}/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) i++;
      try {
        const { parse } = load("yaml") as typeof import("yaml");
        const body = lines.slice(start, i + 1).map((line) => line.slice(4)).join("\n");
        const suffix = i + 1 < lines.length ? "\nend:\n" : "";
        const decoded = parse(`deprecated: ${indicator}\n${body}${suffix}`, { maxAliasCount: 0 }) as { deprecated?: unknown };
        if (typeof decoded.deprecated === "string") deprecated.set(pkg, decoded.deprecated);
      } catch { /* malformed deprecation text */ }
    }
  }
  return (importer) => {
    const versions = projects.get(importer);
    if (!versions) return undefined;
    const locked = new Map<string, Locked>();
    for (const [name, { version: resolved, specifier }] of versions) {
      // `link:` and `file:` are the project's own; an npm alias resolves to `other@1.0.0`.
      if (!resolved) continue;
      const registry = pnpmRegistryResolution(name, resolved);
      if (!registry) continue;
      const { key, target, version } = registry;
      const catalogSpecifier = specifier?.startsWith("catalog:") ? catalogs.get(specifier.slice(8) || "default")?.get(name) : undefined;
      locked.set(name, {
        version, specifier,
        ...(catalogSpecifier ? { catalog: { target, specifier: catalogSpecifier } } : {}),
        ...(deprecated.has(key) ? { deprecated: deprecated.get(key) } : {}),
      });
    }
    return locked;
  };
}

/**
 * package-lock.json and npm-shrinkwrap.json, lockfile versions 2 and 3:
 * `packages` keyed by install path. `importer` as for pnpm.
 */
export function parseNpmLock(text: string): ProjectLock {
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch {
    return () => undefined;
  }
  const packages = (lock as { packages?: unknown } | null)?.packages;
  if (!packages || typeof packages !== "object") return () => undefined;
  const entries = packages as Record<string, Record<string, unknown> | undefined>;
  return (importer) => {
    const base = importer === "." ? "" : importer;
    const own = entries[base];
    if (!own || typeof own !== "object") return undefined;

    const locked = new Map<string, Locked>();
    for (const section of ["peerDependencies", ...SECTIONS]) {
      const deps = own[section];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, specifier] of Object.entries(deps)) {
        // Installed beside the project, or hoisted to the root.
        const entry = entries[`${base ? `${base}/` : ""}node_modules/${name}`] ?? entries[`node_modules/${name}`];
        if (!entry || typeof entry.version !== "string") continue;
        if (section === "peerDependencies") {
          const request = typeof specifier === "string" ? npmSpec(name, specifier) : undefined;
          const target = request?.type === "alias" ? request.subSpec : request;
          if (!target || (target.type !== "range" && target.type !== "version")
            || typeof target.fetchSpec !== "string"
            || (request?.type === "alias" && entry.name !== target.name)
            || !(load("semver") as typeof import("semver")).satisfies(entry.version, target.fetchSpec)) continue;
        }
        locked.set(name, {
          version: entry.version,
          ...(typeof specifier === "string" ? { specifier } : {}),
          ...(typeof entry.deprecated === "string" ? { deprecated: entry.deprecated } : {}),
        });
      }
    }
    return locked;
  };
}
