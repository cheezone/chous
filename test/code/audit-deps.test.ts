import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lintWorkspace } from "../../src/rules/lint";

function project() {
  const root = mkdtempSync(join(tmpdir(), "chous-deps-audit-"));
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
