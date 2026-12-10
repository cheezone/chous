import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getT } from "../../src/i18n";
import { lintWorkspace } from "../../src/rules/lint";
import { reportToJSON } from "../../src/rules/report";

const roots: string[] = [];
const native = join(import.meta.dirname, "../fixtures/native-lockfiles");
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "chous-deps-audit-"));
  roots.push(root);
  return {
    root,
    write(path: string, content: unknown) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    },
  };
}

const name = "fixture-leaf";
const dependency = (spec: string) => ({ [name]: spec });
const lock = (specifier: string, deprecated?: string, importer = "") => ({
  lockfileVersion: 3,
  packages: {
    [importer]: { dependencies: dependency(specifier) },
    [`node_modules/${name}`]: { version: "1.2.3", deprecated },
  },
});
const keys = async (root: string) => (await lintWorkspace({ root })).issues.map((issue) => issue.message.key);

const message = "Use the replacement instead.";

function pnpmLock(specifier: string, importer = ".", dependencyName = name, version = "1.2.3") {
  return `lockfileVersion: '9.0'
importers:
  ${importer}:
    dependencies:
      ${JSON.stringify(dependencyName)}:
        specifier: ${JSON.stringify(specifier)}
        version: ${version}
packages:
  ${JSON.stringify(`${dependencyName}@${version}`)}:
    deprecated: ${message}
snapshots:
  ${JSON.stringify(`${dependencyName}@${version}`)}: {}
`;
}

async function deprecations(root: string) {
  const { findings } = reportToJSON(await lintWorkspace({ root }), getT("en").t);
  return findings.filter(({ key }) => key === "issue.deps.deprecated")
    .map(({ path, params, details }) => ({
      path, name: params.name, version: params.version, message: details?.message,
    }));
}

const expectedDeprecation = { path: "package.json", name, version: "1.2.3", message };

it("reports a declared peer that pnpm resolves and records as deprecated", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", peerDependencies: dependency("^1") });
  write("pnpm-lock.yaml", "settings:\n  autoInstallPeers: true\n" + pnpmLock("^1"));
  expect(await deprecations(root)).toEqual([expectedDeprecation]);
});

it("uses the workspace lockfile when scanning a declared member directly", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", private: true });
  write("pnpm-workspace.yaml", "packages: ['packages/*', '!packages/excluded']\n");
  write("packages/member/package.json", { name: "member", dependencies: dependency("^1") });
  write("packages/excluded/package.json", { name: "excluded", dependencies: dependency("^1") });
  write("pnpm-lock.yaml", pnpmLock("^1", "packages/member").replace(
    "\npackages:", `\n  packages/excluded:
    dependencies:
      ${name}:
        specifier: "^1"
        version: 1.2.3
packages:`,
  ));
  expect(await deprecations(root)).toEqual([{ ...expectedDeprecation, path: "packages/member/package.json" }]);
  expect(await deprecations(join(root, "packages/excluded"))).toEqual([]);
  expect(await deprecations(join(root, "packages/member"))).toEqual([expectedDeprecation]);
  const alias = join(root, "member-alias");
  symlinkSync(join(root, "packages/member"), alias, "junction");
  expect(await deprecations(alias)).toEqual([expectedDeprecation]);
});

it("reports a deprecated registry version resolved through a pnpm catalog", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", private: true, dependencies: dependency("catalog:") });
  write("pnpm-workspace.yaml", `packages: []\ncatalog:\n  ${name}: 1.2.3\n`);
  write("pnpm-lock.yaml", pnpmLock("catalog:").replace("importers:", `catalogs:
  default:
    ${name}:
      specifier: 1.2.3
      version: 1.2.3
importers:`));
  expect(await deprecations(root)).toEqual([expectedDeprecation]);
  write("pnpm-workspace.yaml", `packages: []\ncatalog:\n  ${name}: 2.0.0\n`);
  expect(await deprecations(root)).toEqual([]);
});

it("reads the text of a folded deprecation instead of its YAML indicator", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", dependencies: dependency("^1") });
  write("pnpm-lock.yaml", pnpmLock("^1").replace(`deprecated: ${message}`, "deprecated: >-\n      This version is unsupported.\n      Use the replacement."));
  expect(await deprecations(root)).toEqual([{ ...expectedDeprecation, message: "This version is unsupported. Use the replacement." }]);
});

it("discovers npm workspace members without a lockfile and checks their names", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
  write("packages/a/package.json", { name: "same" });
  write("packages/b/package.json", { name: "same" });
  write("packages/broken/package.json", "{");
  expect(await keys(root)).toContain("issue.workspace.duplicateNames");
});

it("compares parsed pnpm workspace declarations even when no members matched", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", private: true, workspaces: ["packages/*"] });
  write("packages/a/package.json", { name: "a" });
  write("pnpm-workspace.yaml", "packages: ['packages/*']\n");
  expect(await keys(root)).not.toContain("issue.workspace.listsDiffer");
  write("pnpm-workspace.yaml", "packages:\n  - absent/*\n");
  expect(await keys(root)).toContain("issue.workspace.listsDiffer");
});

it("uses only a matching current dependency declaration and its npm lockfile", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", dependencies: dependency("next") });
  write("package-lock.json", lock("latest", "old statement"));
  expect(await keys(root)).not.toContain("issue.deps.deprecated");
  write("package-lock.json", lock("next", "current npm 11 package-lock statement"));
  write("npm-shrinkwrap.json", lock("next"));
  expect(await keys(root)).not.toContain("issue.deps.deprecated");
  write("npm-shrinkwrap.json", lock("next", "current statement"));
  expect(await keys(root)).toContain("issue.deps.deprecated");
});

it("does not find standalone dependency evidence above the scan root", async () => {
  const { root, write } = project();
  write("package-lock.json", lock("latest", "unrelated declaration", "child"));
  write("child/package.json", { name: "child", dependencies: dependency("latest") });
  expect(await keys(join(root, "child"))).not.toContain("issue.deps.deprecated");
});

it("does not treat numeric-looking package tags as declared majors", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", private: true });
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("packages/a/package.json", { name: "a", dependencies: dependency("1-stable") });
  write("packages/b/package.json", { name: "b", dependencies: dependency("2-stable") });
  expect(await keys(root)).not.toContain("issue.workspace.drift");
});

it("uses the requested npm package identity for known deprecations", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", dependencies: { moment: "file:./local" } });
  expect(await keys(root)).not.toContain("issue.deps.obsolete");
  write("package.json", { name: "root", dependencies: { moment: "npm:other-package@1" } });
  expect(await keys(root)).not.toContain("issue.deps.obsolete");
  write("package.json", { name: "root", dependencies: { localName: "npm:moment@latest" } });
  expect(await keys(root)).toContain("issue.deps.obsolete");
});

it("does not attribute an incompatible hoisted npm peer to a workspace member", async () => {
  const findings = await deprecations(join(native, "npm-optional-peer"));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ path: "package.json", name: "bootstrap", version: "3.4.1" });
});

it("uses the shared catalog when the member has its own pnpm lock", async () => {
  const root = join(native, "pnpm-member-catalog");
  const member = await deprecations(join(root, "packages/member"));
  expect(member).toHaveLength(1);
  expect(member[0]).toMatchObject({ path: "package.json", name: "bootstrap", version: "3.4.1" });
  expect(await deprecations(root)).toEqual([{ ...member[0], path: "packages/member/package.json" }]);
});

it("reads pnpm 8 standalone lockfiles with top-level dependencies", async () => {
  const findings = await deprecations(join(native, "pnpm-v6-standalone"));
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({ path: "package.json", name: "bootstrap", version: "3.4.1" });
});

it("uses the current pnpm catalog for known deprecations and framework end of life", async () => {
  const { root, write } = project();
  write("package.json", { name: "root", dependencies: { moment: "catalog:", "@angular/core": "catalog:" } });
  write("pnpm-workspace.yaml", `packages: []
catalog:
  moment: 2.29.4
  '@angular/core': 12.2.0
`);
  expect(await keys(root)).toEqual(expect.arrayContaining(["issue.deps.obsolete", "issue.lifecycle.unsupported"]));
  write("package.json", { name: "root", dependencies: { "@angular/core": "catalog:" } });
  write("pnpm-workspace.yaml", "packages: []\ncatalog:\n  '@angular/core': 20.0.0\n");
  write("pnpm-lock.yaml", pnpmLock("catalog:", ".", "@angular/core", "12.2.0").replace("importers:", `catalogs:
  default:
    '@angular/core':
      specifier: 12.2.0
      version: 12.2.0
importers:`));
  expect(await keys(root)).not.toContain("issue.lifecycle.unsupported");
});
