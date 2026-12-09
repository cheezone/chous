import { lockedDependencies } from "./deps";
import { readManifest } from "./manifest";
import { readText } from "../../fsutil";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { npmSpec } from "../../vfs/npm-spec";
import { parseJsonc } from "../../facts/kit";
import type { LifecycleRule } from "../../types";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";
import { EOL, eolDate, hasEnded, lineOf, type Product } from "../../taste/eol";
import { FACT_EOL } from "../../facts";

type Found = { product: Product; version: string; file: string };
const load = createRequire(import.meta.url);

const read = (path: string) => readText(path);

/** `18`, `v18.1.0`, `^18`, `~18.2`, `18.x`, `3.8` → the pinned version; ranges like `>=18` say nothing. */
export function pinnedVersion(spec: string): string | undefined {
  const m = spec.trim().match(/^(?:[\^~=]|v)?\s*(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-[\w.]+)?$/i);
  if (!m) return undefined;
  const minor = m[2] && /^\d+$/.test(m[2]) ? `.${m[2]}` : "";
  return `${m[1]}${minor}`;
}

/** Node majors that a bounded npm semver range allows. */
export function enginesMajors(spec: string): number[] | undefined {
  if (spec.length > 1024) return undefined;
  try {
    const { Range, minVersion } = load("semver") as typeof import("semver");
    const majors = new Set<number>();
    for (const comparators of new Range(spec).set) {
      const upper = comparators.filter((c) => c.operator.startsWith("<") || (!c.operator && c.value))
        .map((c) => c.semver.major);
      const constraint = comparators.map((c) => c.value).join(" ");
      const lower = minVersion(constraint)?.major;
      if (lower === undefined) continue;
      const highest = Math.min(...upper);
      if (highest - lower > 100 || highest >= Number.MAX_SAFE_INTEGER) return undefined;
      const alternative = new Range(constraint);
      for (let major = lower; major <= highest; major++) {
        const end = " <" + (major + 1) + ".0.0-0";
        const starts = [major + ".0.0", ...comparators.flatMap(({ semver }) =>
          semver.major === major && semver.prerelease.length ? [major + "." + semver.minor + "." + semver.patch + "-0"] : [])];
        if (starts.some((start) => {
          const version = minVersion(constraint + " >=" + start + end);
          return version && alternative.test(version);
        })) majors.add(major);
      }
    }
    return majors.size ? [...majors].sort((a, b) => a - b) : undefined;
  } catch {
    return undefined;
  }
}

const DOCKERFILE = /^(Docker|Container)file(\..+)?$|\.(docker|container)file$/i;

/**
 * The node and python images a Dockerfile builds from, with their tags: through
 * any registry (`public.ecr.aws/docker/library/node:14`), with `ARG` defaults
 * filled in (`ARG V=16` then `FROM node:${V}`).
 */
function baseImages(text: string): Array<[Product, string]> {
  const args = new Map<string, string>();
  let beforeFirstStage = true;
  const images: Array<[Product, string]> = [];
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  const escape = /^#[ \t]*escape[ \t]*=[ \t]*`[ \t]*(?:\r?\n|$)/i.test(text) ? "`" : "\\";
  const expand = (value: string) => value.slice(0, 1024).replace(
    /\$\{(\w+)(?:(:-|-)([^}]*))?\}|\$(\w+)/g, (whole, braced, operator, fallback, bare) => {
      const value = args.get(braced ?? bare);
      return operator && (value === undefined || (operator === ":-" && value === "")) ? fallback : value ?? whole;
    },
  );
  let instruction = "";
  for (const line of text.split(/\r?\n/)) {
    const doc = heredocs[0];
    if (doc) {
      if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) heredocs.shift();
      continue;
    }
    const part = (instruction ? line : line.trimStart()).trimEnd();
    if (!part.trim() || part.trimStart().startsWith("#")) continue;
    if (part.endsWith(escape)) {
      instruction = (instruction + part.slice(0, -1)).slice(0, 1024);
      continue;
    }
    const logical = (instruction + part).slice(0, 1024);
    instruction = "";
    if (/^(?:RUN|COPY)[ \t]/i.test(logical)) {
      // Skip shell strings and escaped characters before looking for real redirects.
      for (const m of logical.matchAll(/'[^']*'|"(?:\\.|[^"\\])*"|\\.|(?:^|[ \t])<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|([^\s"'\\<>&;|]+))/g)) {
        const delimiter = m[2] ?? m[3] ?? m[4];
        if (delimiter) heredocs.push({ delimiter, stripTabs: Boolean(m[1]) });
      }
    }
    if (!/^FROM[ \t]/i.test(logical)) {
      if (beforeFirstStage) {
        const arg = /^ARG[ \t]+(\w+)=(?:"([^"]*)"|'([^']*)'|([^ \t]*))/i.exec(logical);
        if (arg) args.set(arg[1]!, expand((arg[2] ?? arg[3] ?? arg[4])!).slice(0, 128));
      }
      continue;
    }
    beforeFirstStage = false;
    const m = /^FROM[ \t]+(?:--\S+[ \t]+)*(?:[\w.-]+(?::\d+)?\/)*(node|python):([\w.-]+)(?=$|[ \t]|@)/i.exec(expand(logical));
    if (m) images.push([m[1]!.toLowerCase() as Product, m[2]!]);
  }
  return images;
}

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const DEVCONTAINER = /(^|\/)\.devcontainer(\/[^/]+)?\/devcontainer\.json$|(^|\/)\.devcontainer\.json$/;
const IMAGE = /^((?:[\w.-]+(?::\d+)?\/)*)(javascript-node|typescript-node|node|python):([\w.-]+)(?:@[\w:+.-]+)?$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function containerVersion(value: unknown, devcontainer = false): [Product, string] | undefined {
  if (typeof value !== "string") return undefined;
  const match = IMAGE.exec(value.trim());
  if (!match) return undefined;
  const [, registry, image, tag] = match;
  if (!devcontainer && image !== "node" && image !== "python") return undefined;
  return [image === "python" ? "python" : "node", devcontainer && registry!.includes("devcontainers/") ? tag!.replace(/^\d+-(?=\d)/, "") : tag!];
}

function workflowRuntimes(text: string): Array<[Product, string]> {
  let workflow: Record<string, unknown>;
  try {
    // Preserve scalar spelling, e.g. the unquoted Python version 3.10.
    const { parse: parseYaml } = load("yaml") as typeof import("yaml");
    workflow = record(parseYaml(text, { schema: "failsafe", maxAliasCount: 0 }));
  } catch {
    return [];
  }
  const found: Array<[Product, string]> = [];
  for (const value of Object.values(record(workflow.jobs))) {
    const job = record(value);
    const image = containerVersion(typeof job.container === "string" ? job.container : record(job.container).image);
    if (image) found.push(image);
    if (!Array.isArray(job.steps)) continue;
    for (const value of job.steps) {
      const { uses, with: inputs } = record(value);
      const action = typeof uses === "string" ? /^actions\/setup-(node|python)@\S+$/i.exec(uses) : undefined;
      if (!action) continue;
      const product = action[1]!.toLowerCase() as Product;
      const version = record(inputs)[product + "-version"];
      if (typeof version === "string" && !/[\r\n]/.test(version.trim())) found.push([product, version]);
    }
  }
  return found;
}

function devcontainerRuntimes(text: string): Array<[Product, string]> {
  const config = record(parseJsonc(text));
  const found: Array<[Product, string]> = [];
  const image = containerVersion(config.image, true);
  if (image) found.push(image);
  for (const [name, feature] of Object.entries(record(config.features))) {
    const matched = /^ghcr\.io\/devcontainers\/features\/(node|python)(?::\d+)?$/.exec(name);
    const version = record(feature).version;
    if (matched && typeof version === "string") found.push([matched[1] as Product, version]);
  }
  return found;
}

/** `lts/gallium`, `gallium`, `fermium-alpine`: the version a codename stands for, from its makers' schedule. */
function byCodename(product: Product, raw: string): string | undefined {
  const name = /^(?:lts\/)?([a-z]+)(?:-[\w.]+)?$/i.exec(raw.trim())?.[1]?.toLowerCase();
  return name ? EOL[product].versions.find((v) => v.name === name)?.version : undefined;
}

/**
 * Versions the project actually runs on: version files, Dockerfiles, Volta's
 * pin and framework deps. `engines` is a promise of compatibility, not a
 * runtime, and is checked separately.
 */
function findVersions(context: RuleValidatorContext, workflows: boolean, pkg: Record<string, any> | undefined): Found[] {
  const { root, snapshot } = context;
  const found: Found[] = [];
  const at = (name: string) => resolve(root, name);
  const add = (product: Product, raw: string | undefined, file: string) => {
    const version = raw ? (pinnedVersion(raw) ?? byCodename(product, raw)) : undefined;
    if (version) found.push({ product, version, file });
  };

  for (const name of [".nvmrc", ".node-version"]) {
    if (!snapshot.exists(name)) continue;
    const text = read(at(name));
    if (name === ".nvmrc") {
      const versions = text.split(/\r?\n/).map((line) => line.split("#", 1)[0]!.trim()).filter(Boolean);
      if (versions.length === 1) add("node", versions[0], name);
    } else {
      add("node", text.split(/\r?\n/)[0], name);
    }
  }
  if (snapshot.exists(".python-version")) add("python", read(at(".python-version")).split(/\r?\n/)[0], ".python-version");
  if (snapshot.exists(".tool-versions")) {
    for (const line of read(at(".tool-versions")).split(/\r?\n/)) {
      const [tool, version] = line.trim().split(/\s+/);
      if (tool === "nodejs" || tool === "node") add("node", version, ".tool-versions");
      if (tool === "python") add("python", version, ".tool-versions");
    }
  }
  // Every Dockerfile of the project (`docker/Dockerfile`, `api.Dockerfile`): what each image runs.
  for (const [rel, entry] of snapshot.byRel) {
    if (entry.isDir || !DOCKERFILE.test(entry.name) || context.snapshot.notOurs.test(rel)) continue;
    for (const [image, tag] of baseImages(read(entry.absPath))) add(image, tag, rel);
  }
  for (const [rel, entry] of snapshot.byRel) {
    if (entry.isDir) continue;
    const runtimes = workflows && WORKFLOW.test(rel) ? workflowRuntimes : DEVCONTAINER.test(rel) ? devcontainerRuntimes : undefined;
    if (!runtimes || snapshot.notOurs.test(rel)) continue;
    for (const [product, version] of runtimes(read(entry.absPath))) add(product, version, rel);
  }

  if (pkg) {
    if (typeof pkg.volta?.node === "string") add("node", pkg.volta.node, "package.json (volta)");
    const deps = { ...record(pkg.devDependencies), ...record(pkg.dependencies), ...record(pkg.optionalDependencies) };
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string") continue;
      const request = npmSpec(name, spec);
      const source = request?.type === "alias" ? request.subSpec : request;
      if (!source || !["version", "range", "tag"].includes(source.type)) continue;
      const fact = FACT_EOL.find(({ dep }) => dep && dep === source.name);
      if (!fact) continue;
      const locked = lockedDependencies(root, context.lockfiles, context.workspaceRoot)?.get(name);
      const resolved = locked?.specifier === spec
        ? (load("semver") as typeof import("semver")).parse(locked.version)
        : null;
      if (resolved) {
        add(fact.product, resolved.major + "." + resolved.minor, "package.json");
      } else if (source.type !== "tag" && request?.type !== "alias") {
        const pin = source.fetchSpec;
        if (typeof pin === "string") add(fact.product, pin, "package.json");
      }
    }
  }

  for (const entry of snapshot.listDir(".")) {
    if (entry.isDir || !/^(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/.test(entry.name)) continue;
    for (const dependency of djangoDependencies(entry.name, read(entry.absPath))) {
      const m = /^django[ \t]*(==|~=)[ \t]*(\d+\.\d+)(\.\d+|\.\*)?(?:[ \t]+#.*)?$/i.exec(dependency.trim());
      if (m && (m[1] === "==" || /^\.\d+$/.test(m[3] ?? ""))) add("django", m[2], entry.name);
    }
  }
  return found;
}

function djangoDependencies(file: string, text: string): string[] {
  if (file.endsWith(".txt")) return text.split(/\r?\n/);
  try {
    const toml = (load("smol-toml") as typeof import("smol-toml")).parse(text);
    const pep621 = record(toml.project).dependencies;
    const tables = file === "Pipfile" ? [toml.packages, toml["dev-packages"]] : [record(record(toml.tool).poetry).dependencies];
    const named = tables.flatMap((table) => Object.entries(record(table)).flatMap(([name, value]) => {
      const spec = typeof value === "string" ? value : record(value).version;
      return name.toLowerCase() === "django" && typeof spec === "string" ? ["django" + spec] : [];
    }));
    return [...(Array.isArray(pep621) ? pep621.filter((val): val is string => typeof val === "string") : []), ...named];
  } catch {
    return [];
  }
}

/** Runtimes and frameworks past their published end of life. */
export function checkLifecycle(rule: LifecycleRule, context: RuleValidatorContext): void {
  const today = context.today ?? new Date().toISOString().slice(0, 10);
  const { manifest } = context.snapshot;
  const pkg = manifest.exists ? readManifest(manifest.path, manifest.raw) : undefined;
  const found = findVersions(context, Boolean(rule.workflows), pkg);
  for (const { product, version, file } of found) {
    const date = eolDate(product, version);
    if (!hasEnded(date, today)) continue;
    const { label } = EOL[product];
    const release = lineOf(product, version);
    const name = `${label} ${release}`;
    context.rawIssues.push(issueFromRule(rule, {
      path: `${resolve(context.root, file)}#eol:${product}:${release}`,
      displayPath: file,
      label: name,
      message: date
        ? { key: "issue.lifecycle.ended", params: { name, date, use: { t: `eol.${product}` } } }
        : { key: "issue.lifecycle.unsupported", params: { name, use: { t: `eol.${product}` } } },
    }));
  }

  // A compatibility promise made only to versions that have all ended.
  const spec = (pkg?.engines as { node?: unknown } | undefined)?.node;
  const declared = typeof spec === "string" ? enginesMajors(spec) : undefined;
  if (declared) {
    const dates = declared.map((m) => eolDate("node", String(m)));
    if (dates.every((d) => hasEnded(d, today))) {
      const last = dates.sort().at(-1)!;
      context.rawIssues.push(issueFromRule(rule, {
        path: `${context.snapshot.manifest.path}#engines`,
        displayPath: "package.json (engines.node)",
        message: { key: "issue.lifecycle.declared", params: { versions: declared.map((m) => `Node ${m}`).join(", "), date: last, use: { t: "eol.nodeEngines" } } },
      }));
    }
  }
}
