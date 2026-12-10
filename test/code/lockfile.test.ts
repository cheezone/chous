import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { parseNpmLock, parsePnpmLock } from "../../src/vfs/lockfile";
import { lintWorkspace } from "../../src/rules/lint";
import { getT } from "../../src/i18n";
import { reportToJSON } from "../../src/rules/report";

const PNPM = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0

packages:

  pnpm@12.0.0:
    resolution: {integrity: sha512-x}

---
lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      vue-i18n:
        specifier: 9.14.5
        version: 9.14.5(vue@3.5.12(typescript@5.6.2))
      '@scope/fine':
        specifier: ^1.0.0
        version: 1.2.0
      shared:
        specifier: workspace:*
        version: link:packages/shared
    devDependencies:
      strip:
        specifier: npm:string-width@4
        version: string-width@4.2.3

  packages/shared:
    dependencies:
      evalite:
        specifier: 1.0.0-beta.16
        version: 1.0.0-beta.16

packages:

  vue-i18n@9.14.5:
    resolution: {integrity: sha512-x}
    deprecated: v9 and v10 no longer supported. please migrate to v11.

  '@scope/fine@1.2.0':
    resolution: {integrity: sha512-x}

  string-width@4.2.3:
    resolution: {integrity: sha512-x}
    deprecated: 'It''s old'

  evalite@1.0.0-beta.16:
    resolution: {integrity: sha512-x}
    deprecated: 'No longer maintained. Recommended replacement: Langfuse.'
`;

describe("lockfiles", () => {
  it("reads pnpm's resolved versions and deprecations, per project, through peers, aliases and documents", () => {
    expect(Object.fromEntries(parsePnpmLock(PNPM)(".")!)).toEqual({
      "vue-i18n": { version: "9.14.5", specifier: "9.14.5", deprecated: "v9 and v10 no longer supported. please migrate to v11." },
      "@scope/fine": { version: "1.2.0", specifier: "^1.0.0" },
      strip: { version: "4.2.3", specifier: "npm:string-width@4", deprecated: "It's old" },
    });
    expect(parsePnpmLock(PNPM)("packages/shared")!.get("evalite")?.deprecated).toBe("No longer maintained. Recommended replacement: Langfuse.");
    expect(parsePnpmLock(PNPM)("elsewhere")).toBeUndefined();
  });

  it("reads pnpm lockfile 6 keys", () => {
    const v6 = "lockfileVersion: '6.0'\n\nimporters:\n\n  .:\n    dependencies:\n      left-pad:\n        specifier: ^1.3.0\n        version: 1.3.0\n\npackages:\n\n  /left-pad@1.3.0:\n    resolution: {integrity: sha512-x}\n    deprecated: use String.prototype.padStart()\n";
    expect(parsePnpmLock(v6)(".")!.get("left-pad")).toEqual({ version: "1.3.0", specifier: "^1.3.0", deprecated: "use String.prototype.padStart()" });
  });

  it("does not treat a version-looking URL suffix as a pnpm registry version", () => {
    const lock = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      asset:
        specifier: https://example.invalid/releases/asset@1.2.3
        version: https://example.invalid/releases/asset@1.2.3
packages:
  asset@https://example.invalid/releases/asset@1.2.3:
    resolution: {tarball: 'https://example.invalid/releases/asset@1.2.3'}
`;
    expect(parsePnpmLock(lock)(".")?.get("asset")).toBeUndefined();
  });

  it("reads npm's lockfile, installed beside the project or hoisted", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { glob: "^7" }, devDependencies: { ok: "1" } },
        "node_modules/glob": { version: "7.2.3", deprecated: "Old versions of glob are not supported" },
        "node_modules/ok": { version: "1.0.0" },
        "apps/web": { dependencies: { glob: "^10" } },
        "apps/web/node_modules/glob": { version: "10.5.0" },
      },
    });
    expect(Object.fromEntries(parseNpmLock(lock)(".")!)).toEqual({ glob: { version: "7.2.3", specifier: "^7", deprecated: "Old versions of glob are not supported" }, ok: { version: "1.0.0", specifier: "1" } });
    expect(parseNpmLock(lock)("apps/web")!.get("glob")).toEqual({ version: "10.5.0", specifier: "^10" });
    expect(parseNpmLock(lock)("apps/api")).toBeUndefined();
    expect(parseNpmLock("null")(".")).toBeUndefined();
  });

  it("smells a direct dependency its authors deprecated, in their words, and leaves what chous already knows", async () => {
    const root = mkdtempSync(join(tmpdir(), "chous-lock-"));
    const write = (path: string, content: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    };
    write("package.json", JSON.stringify({ name: "a", private: true, dependencies: { "vue-i18n": "9.14.5", request: "^2", moment: "2.30.1" }, devDependencies: { eslint: "8.57.0" } }));
    write("package-lock.json", JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { "vue-i18n": "9.14.5", request: "^2", moment: "2.30.1" }, devDependencies: { eslint: "8.57.0" } },
        "node_modules/moment": { version: "2.30.1", deprecated: "known to chous by its README" },
        "node_modules/vue-i18n": { version: "9.14.5", deprecated: "v9 and v10 no longer supported. please migrate to v11." },
        "node_modules/request": { version: "2.88.2", deprecated: "request has been deprecated" },
        "node_modules/eslint": { version: "8.57.0", deprecated: "This version is no longer supported." },
        "node_modules/transitive": { version: "1.0.0", deprecated: "gone" },
      },
    }));
    const found = (await lintWorkspace({ root, today: "2026-11-25" })).issues.filter((i) => i.ruleKind === "deprecated");
    expect(found.map((i) => [i.displayPath, i.message.params])).toEqual([
      ["package.json (request)", { name: "request", version: "2.88.2", message: "request has been deprecated" }],
      ["package.json (vue-i18n)", { name: "vue-i18n", version: "9.14.5", message: "v9 and v10 no longer supported. please migrate to v11." }],
    ]);
  });

  it("quotes 300 characters of a long deprecation to a person, and all of it in the details", async () => {
    const root = mkdtempSync(join(tmpdir(), "chous-lock-long-"));
    const words = "x".repeat(1000);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "a", private: true, dependencies: { old: "1.0.0" } }));
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { old: "1.0.0" } }, "node_modules/old": { version: "1.0.0", deprecated: words } } }));
    const [issue] = (await lintWorkspace({ root })).issues.filter((i) => i.ruleKind === "deprecated");
    expect(String(issue!.message.params?.message)).toHaveLength(300);
    expect(issue!.details).toEqual({ message: words });
  });

  it("keeps a scoped dependency name separate from its workspace manifest path in JSON", async () => {
    const root = mkdtempSync(join(tmpdir(), "chous-lock-scoped-"));
    const member = join(root, "packages", "app");
    const name = "@scope/retired";
    const dependencies = { [name]: "1.0.0" };
    mkdirSync(member, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "root", private: true }));
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    writeFileSync(join(member, "package.json"), JSON.stringify({ name: "app", dependencies }));
    writeFileSync(join(member, "package-lock.json"), JSON.stringify({
      lockfileVersion: 3,
      packages: { "": { dependencies }, [`node_modules/${name}`]: { version: "1.0.0", deprecated: "retired" } },
    }));

    const report = reportToJSON(await lintWorkspace({ root }), getT("en").t);
    const finding = report.findings.find(({ key }) => key === "issue.deps.deprecated");
    expect(finding).toMatchObject({ path: "packages/app/package.json", params: { name } });
    expect(finding?.message).toContain(name);
  });
});

describe("lockfile hygiene", () => {
  it("reports two package-manager lockfiles for one application as a smell", async () => {
    // OC-editor v0.22.26 documents both install commands and commits both locks next to the same manifest.
    // https://github.com/nekibud/OC-editor/blob/e7810a921a5a9e5a9b9c4b39e0913c1d660a96c8/README.md#L194
    // https://github.com/nekibud/OC-editor/tree/e7810a921a5a9e5a9b9c4b39e0913c1d660a96c8
    // Both synthetic locks resolve the same dependency version to isolate the cost of two lockfiles.
    const root = mkdtempSync(join(tmpdir(), "chous-dual-lock-"));
    const packageName = "dual-lock-app";
    const dependencies = { picocolors: "1.1.1" };
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: packageName, private: true, dependencies }));
    writeFileSync(join(root, "README.md"), "# Install\n\nRun `pnpm install` or `npm install`.\n");
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({
      name: packageName,
      lockfileVersion: 3,
      packages: { "": { name: packageName, dependencies }, "node_modules/picocolors": { version: "1.1.1" } },
    }));

    expect((await lintWorkspace({ root })).issues.filter(({ verdict }) => verdict === "smell")).toEqual([]);

    writeFileSync(join(root, "pnpm-lock.yaml"), `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      picocolors:
        specifier: 1.1.1
        version: 1.1.1
packages:
  picocolors@1.1.1:
    resolution: {tarball: https://registry.npmjs.org/picocolors/-/picocolors-1.1.1.tgz}
snapshots:
  picocolors@1.1.1: {}
`);
    const smells = (await lintWorkspace({ root })).issues.filter(({ verdict }) => verdict === "smell");
    expect(smells).toMatchObject([{
      value: "order",
      details: { files: ["package-lock.json", "pnpm-lock.yaml"] },
    }]);
  });
});

describe("workspace lock lookup", () => {
  it("isolates each importer's direct dependencies for both formats in any query order", () => {
    const dirs = [".", "apps/a", "apps/a-extra", "packages/包"];
    const packages: Record<string, object> = {};
    const importers: string[] = [];
    const versions: string[] = [];
    for (const [i, dir] of dirs.entries()) {
      const base = dir === "." ? "" : dir + "/";
      const version = i + ".0.0";
      const deprecated = "retired " + i;
      packages[dir === "." ? "" : dir] = { dependencies: { widget: version } };
      packages[base + "node_modules/widget"] = { version, deprecated };
      importers.push(`  ${dir}:\n    dependencies:\n      widget:\n        specifier: ${version}\n        version: ${version}`);
      versions.push(`  widget@${version}:\n    deprecated: ${deprecated}`);
    }
    for (const lookup of [
      parseNpmLock(JSON.stringify({ packages })),
      parsePnpmLock(["importers:", ...importers, "packages:", ...versions].join("\n")),
    ]) {
      for (const dir of [...dirs, ...dirs.toReversed()]) {
        const i = dirs.indexOf(dir);
        expect([...lookup(dir)!]).toEqual([["widget", { version: i + ".0.0", specifier: i + ".0.0", deprecated: "retired " + i }]]);
      }
      expect(lookup("unlisted")).toBeUndefined();
    }
  });
});
