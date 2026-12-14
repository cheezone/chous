import { dependencySpec, lockedDependencies, matchesLockedSpec } from "./deps";
import { readManifest } from "./manifest";
import { readText } from "../../fsutil";
import { resolve } from "node:path";
import { createRequire } from "node:module";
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
  const m = spec.trim().match(/^(?:[\^~=]|v)?\s*(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:-[\w.-]+)?$/i);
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
    const expanded = expand(logical);
    const m = /^FROM[ \t]+(?:--\S+[ \t]+)*(?:[\w.-]+(?::\d+)?\/)*(node|python|ruby|php|golang):([\w.-]+)(?=$|[ \t]|@)/i.exec(expanded);
    if (m) {
      const image = m[1]!.toLowerCase();
      images.push([image === "golang" ? "go" : image as Product, m[2]!]);
    } else {
      const dotnet = /^FROM[ \t]+(?:--\S+[ \t]+)*(?:[\w.-]+(?::\d+)?\/)*dotnet\/(?:core\/)?(?:sdk|aspnet|runtime):([\w.-]+)(?=$|[ \t]|@)/i.exec(expanded);
      if (dotnet) images.push(["dotnet", dotnet[1]!]);
    }
  }
  return images;
}

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const DEVCONTAINER = /(^|\/)\.devcontainer(\/[^/]+)?\/devcontainer\.json$|(^|\/)\.devcontainer\.json$/;
const IMAGE = /^((?:[\w.-]+(?::\d+)?\/)*)(javascript-node|typescript-node|node|python|ruby|php|golang|go|dotnet):([\w.-]+)(?:@[\w:+.-]+)?$/;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function runtimeProduct(name: string): Product | undefined {
  const lower = name.toLowerCase();
  if (lower === "javascript-node" || lower === "typescript-node" || lower === "nodejs" || lower === "node") return "node";
  if (lower === "golang" || lower === "go") return "go";
  if (lower === "dotnet-core" || lower === "dotnet") return "dotnet";
  if (lower === "python" || lower === "ruby" || lower === "php") return lower;
  return undefined;
}

function cleanRuntimeVersion(product: Product, raw: string): string {
  const trimmed = raw.trim();
  if (product === "ruby") return trimmed.replace(/^ruby-/i, "");
  if (product === "go") return trimmed.replace(/^go(?=\d)/i, "");
  return trimmed;
}

function containerVersion(value: unknown, devcontainer = false): [Product, string] | undefined {
  if (typeof value !== "string") return undefined;
  const match = IMAGE.exec(value.trim());
  if (!match) return undefined;
  const [, registry, image, tag] = match;
  const product = runtimeProduct(image!);
  if (!product || (!devcontainer && image !== "node" && image !== "python" && image !== "ruby" && image !== "php" && image !== "golang")) return undefined;
  return [product, devcontainer && registry!.includes("devcontainers/") ? tag!.replace(/^\d+-(?=\d)/, "") : tag!];
}

function workflowRuntimes(text: string, readVersionFile: (path: string) => string | undefined): Array<[Product, string]> {
  const found: Array<[Product, string]> = [];
  try {
    const { parseDocument, isAlias, isMap, isScalar, isSeq, visit } = load("yaml") as typeof import("yaml");
    // Keep scalar spelling and follow aliases only at the fields the rule uses.
    const document = parseDocument(text, { schema: "failsafe" });
    if (document.errors.length) return [];
    const anchors = new Map<string, unknown>();
    const aliases = new WeakMap<object, unknown>();
    visit(document, {
      Alias: (_key, node) => { aliases.set(node, anchors.get(node.source)); },
      Node: (_key, node) => { if ("anchor" in node && node.anchor) anchors.set(node.anchor, node); },
    });
    const resolve = (node: unknown) => isAlias(node) ? aliases.get(node) : node;
    const lookups = new WeakMap<object, Map<string, unknown>>();
    const get = (node: unknown, key: string) => {
      if (!isMap(node)) return undefined;
      const values = lookups.get(node) ?? new Map<string, unknown>();
      if (!lookups.has(node)) lookups.set(node, values);
      if (!values.has(key)) values.set(key, resolve(node.get(key, true)));
      return values.get(key);
    };
    const string = (node: unknown) => isScalar(node) && typeof node.value === "string" ? node.value : undefined;
    const jobs = get(document.contents, "jobs");
    if (!isMap(jobs)) return [];
    const visitedJobs = new Set<unknown>();
    const visitedSteps = new Set<unknown>();
    for (const entry of jobs.items) {
      const job = resolve(entry.value);
      if (visitedJobs.has(job)) continue;
      visitedJobs.add(job);
      const container = get(job, "container");
      const image = containerVersion(string(container) ?? string(get(container, "image")));
      if (image) found.push(image);
      const steps = get(job, "steps");
      if (!isSeq(steps) || visitedSteps.has(steps)) continue;
      visitedSteps.add(steps);
      for (const value of steps.items) {
        const step = resolve(value);
        if (visitedSteps.has(step)) continue;
        visitedSteps.add(step);
        const uses = string(get(step, "uses"));
        const action = uses && /^(?:actions\/setup-(node|python|go|dotnet)|ruby\/setup-(ruby)|shivammathur\/setup-(php))@\S+$/i.exec(uses);
        if (!action) continue;
        const product = (action[1] ?? action[2] ?? action[3])!.toLowerCase() as Product;
        const inputs = get(step, "with");
        const path = string(get(inputs, product + "-version-file"));
        const skipFile = product === "go" && path && /(?:^|\/)go\.(?:mod|work)$/.test(path);
        const raw = string(get(inputs, product + "-version")) ?? (path && !skipFile ? readVersionFile(path) : undefined);
        const version = raw !== undefined ? cleanRuntimeVersion(product, raw) : undefined;
        if (version !== undefined && !/[\r\n]/.test(version)) found.push([product, version]);
      }
    }
  } catch {
    return [];
  }
  return found;
}

function devcontainerRuntimes(text: string): Array<[Product, string]> {
  const config = record(parseJsonc(text));
  const found: Array<[Product, string]> = [];
  const image = containerVersion(config.image, true);
  if (image) found.push(image);
  for (const [name, feature] of Object.entries(record(config.features))) {
    const matched = /^ghcr\.io\/devcontainers\/features\/(node|python|ruby|php|go|dotnet)(?::\d+)?$/.exec(name);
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
function findVersions(context: RuleValidatorContext, workflows: boolean, pkg: Record<string, any> | undefined, today: string): Found[] {
  const { root, snapshot } = context;
  const found: Found[] = [];
  const at = (name: string) => resolve(root, name);
  const runtimeFile = (name: string) => (!context.runtimeFiles || context.runtimeFiles.has(name)) && snapshot.exists(name);
  const add = (product: Product, raw: string | undefined, file: string) => {
    const clean = raw ? cleanRuntimeVersion(product, raw) : undefined;
    const version = clean ? (pinnedVersion(clean) ?? byCodename(product, clean)) : undefined;
    if (version) found.push({ product, version, file });
  };

  for (const name of [".nvmrc", ".node-version"]) {
    if (!runtimeFile(name)) continue;
    const text = read(at(name));
    if (name === ".nvmrc") {
      const versions = text.split(/\r?\n/).map((line) => line.split("#", 1)[0]!.trim()).filter(Boolean);
      if (versions.length === 1) add("node", versions[0], name);
    } else {
      add("node", text.split(/\r?\n/)[0], name);
    }
  }
  for (const [file, product] of [[".python-version", "python"], [".ruby-version", "ruby"], [".go-version", "go"]] as const) {
    if (runtimeFile(file)) add(product, read(at(file)).split(/\r?\n/)[0], file);
  }
  if (runtimeFile(".tool-versions")) {
    for (const line of read(at(".tool-versions")).split(/\r?\n/)) {
      const [tool, version] = line.trim().split(/\s+/);
      const product = tool ? runtimeProduct(tool) : undefined;
      if (product) add(product, version, ".tool-versions");
    }
  }
  if (runtimeFile("global.json")) {
    const globalJson = record(parseJsonc(read(at("global.json"))));
    const sdk = record(globalJson.sdk);
    const version = typeof sdk.version === "string" ? sdk.version : undefined;
    const rollForward = typeof sdk.rollForward === "string" ? sdk.rollForward.toLowerCase() : undefined;
    // global.json requires a full SDK version. Wildcards such as 8.0.x are valid in setup-dotnet only.
    if (version && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) && rollForward !== "major" && rollForward !== "latestmajor") {
      const pinned = pinnedVersion(version);
      const major = pinned ? Number(pinned.split(".")[0]) : NaN;
      const allowsNewerMinor = rollForward === "minor" || rollForward === "latestminor";
      if (!allowsNewerMinor || major >= 5) add("dotnet", version, "global.json");
      else if (!Number.isNaN(major)) {
        const channels = EOL.dotnet.versions.filter((v) => Number(v.version.split(".")[0]) === major);
        if (channels.length && channels.every((c) => hasEnded(c.date, today))) {
          add("dotnet", channels.at(-1)!.version, "global.json");
        }
      }
    }
  }
  // Every Dockerfile of the project (`docker/Dockerfile`, `api.Dockerfile`): what each image runs.
  for (const [rel, entry] of snapshot.byRel) {
    if (entry.isDir || !DOCKERFILE.test(entry.name) || context.snapshot.notOurs.test(rel)) continue;
    for (const [image, tag] of baseImages(read(entry.absPath))) add(image, tag, rel);
  }
  for (const [rel, entry] of snapshot.byRel) {
    if (entry.isDir) continue;
    const workflow = workflows && WORKFLOW.test(rel);
    if ((!workflow && !DEVCONTAINER.test(rel)) || snapshot.notOurs.test(rel)) continue;
    if (workflow) {
      const runtime = workflowRuntimes(read(entry.absPath), (path) => {
        const file = snapshot.byRel.get(path.replace(/^\.\//, ""));
        if (file && !file.isDir && !snapshot.notOurs.test(file.relPath)) return read(file.absPath).trim();
      });
      for (const [product, version] of runtime) add(product, version, rel);
    } else {
      for (const [product, version] of devcontainerRuntimes(read(entry.absPath))) add(product, version, rel);
    }
  }

  if (pkg) {
    if (typeof pkg.volta?.node === "string") add("node", pkg.volta.node, "package.json (volta)");
    const deps = { ...record(pkg.devDependencies), ...record(pkg.dependencies), ...record(pkg.optionalDependencies) };
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string") continue;
      const request = dependencySpec(context, name, spec);
      const source = request?.type === "alias" ? request.subSpec : request;
      if (!source || !["version", "range", "tag"].includes(source.type)) continue;
      const fact = FACT_EOL.find(({ dep }) => dep && dep === source.name);
      if (!fact) continue;
      const locked = lockedDependencies(root, context.lockfiles, context.workspaceRoot)?.get(name);
      const resolved = matchesLockedSpec(context, name, spec, locked)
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
    if (entry.isDir || (context.runtimeFiles && !context.runtimeFiles.has(entry.name))
      || !/^(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/.test(entry.name)) continue;
    for (const dependency of djangoDependencies(entry.name, read(entry.absPath))) {
      const m = /^django(?:\[[\w., \t-]+\])?[ \t]*(==|~=)[ \t]*(\d+\.\d+)(\.\d+|\.\*)?(?:[ \t]+#.*)?$/i.exec(dependency.trim());
      if (m && (m[1] === "==" || /^\.\d+$/.test(m[3] ?? ""))) add("django", m[2], entry.name);
    }
  }
  return found;
}

function djangoDependencies(file: string, text: string): string[] {
  if (file.endsWith(".txt")) return text.replace(/\\\r?\n[ \t]*/g, " ").split(/\r?\n/)
    .map((requirement) => {
      const option = requirement.search(/--hash(?=[ \t=])/);
      return option > 0 && /[ \t]/.test(requirement[option - 1]!) ? requirement.slice(0, option).trimEnd() : requirement;
    });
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
  const found = findVersions(context, Boolean(rule.workflows), pkg, today);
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
