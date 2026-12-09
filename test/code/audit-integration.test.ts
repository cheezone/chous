import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { checkWorkspaces } from "../../src/agents/core";
import { lintWorkspace } from "../../src/rules/lint";

const CLI = resolve(import.meta.dirname, "../../src/cli.ts");
const TSX = import.meta.resolve("tsx");

function inTemp<T>(test: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "chous-integration-"));
  try {
    return test(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function write(root: string, path: string, contents: string | Buffer) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function git(root: string, ...args: string[]) {
  const proc = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.precomposeunicode=false", ...args], { cwd: root, encoding: "utf8" });
  expect(proc.status, proc.stderr).toBe(0);
  return proc.stdout.trim();
}

function check(root: string, ...args: string[]) {
  const proc = spawnSync(process.execPath, ["--import", TSX, CLI, ...args, "--json", "-l", "en"], { cwd: root, encoding: "utf8" });
  expect([0, 1], proc.stderr).toContain(proc.status);
  return { code: proc.status, findings: JSON.parse(proc.stdout).findings };
}

it("scans files revealed by a deletion-only change to root attributes", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".gitattributes", "src/** linguist-generated\n");
  write(root, "src/firstFile.ts", "export const one = 1;\n");
  write(root, "src/second-file.ts", "export const two = 2;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  expect(check(root).code).toBe(0);
  git(root, "rm", "-q", ".gitattributes");
  expect(check(root).code).toBe(1);
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({ code: 1, findings: [{ key: "issue.twins.styles", path: "src/" }] });
  }
}));

it("keeps selected files Git tracks even though .gitignore ignores them", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".gitignore", "ignored.txt\n");
  write(root, "src/ignored.txt", "before\n");
  git(root, "add", ".gitignore");
  git(root, "add", "-f", "src/ignored.txt");
  git(root, "commit", "-qm", "Base");
  write(root, "src/ignored.txt", "after\n");
  git(root, "add", "-f", "src/ignored.txt");
  for (const mode of ["--changed=HEAD", "--staged", "src/ignored.txt"]) {
    expect(check(root, mode)).toMatchObject({ code: 1, findings: [{ key: "issue.leftover.ignoredTracked", path: "src/ignored.txt" }] });
  }
}));

it("leaves standalone findings in unrelated workspace packages outside scoped scans", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "package.json", '{"private":true,"name":"root","version":"1.0.0","packageManager":"npm@11.0.0","workspaces":["packages/*","legacy/*"]}');
  write(root, "package-lock.json", '{"name":"root","version":"1.0.0","lockfileVersion":3,"packages":{}}');
  write(root, "packages/current/package.json", '{"name":"current","version":"1.0.0"}');
  write(root, "legacy/unrelated/package.json", '{"name":"unrelated","version":"1.0.0"}');
  write(root, "legacy/unrelated/.nvmrc", "16\n");
  write(root, "packages/current/new.ts", "export const id = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "packages/current/new.ts", "export const id = 2;\n");
  git(root, "add", "packages/current/new.ts");
  expect(check(root)).toMatchObject({ code: 1, findings: [{ key: "issue.lifecycle.ended" }] });
  for (const mode of ["--changed=HEAD", "--staged", "packages/current/new.ts"]) {
    expect(check(root, mode)).toEqual({ code: 0, findings: [] });
  }
}));

it("uses the encoded blob bytes in the index for staged scans", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".gitattributes", ".nvmrc working-tree-encoding=UTF-16LE\n");
  write(root, ".nvmrc", Buffer.from("16\n", "utf16le"));
  git(root, "add", ".");
  expect(git(root, "show", ":.nvmrc")).toBe("16");
  expect(check(root, "--staged")).toMatchObject({ code: 1, findings: [{ key: "issue.lifecycle.ended" }] });
}));

it("omits intent-to-add files and keeps genuinely staged empty files", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "package.json", '{"name":"example"}');
  write(root, "pnpm-lock.yaml", 'lockfileVersion: "9.0"\n');
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "package-lock.json", '{}\n');
  git(root, "add", "-N", "package-lock.json");
  write(root, "README.md", "");
  git(root, "add", "README.md");
  expect(git(root, "diff", "--cached", "--name-only")).toBe("README.md");
  expect(check(root, "--staged")).toEqual({ code: 0, findings: [] });
  write(root, "package-lock.json", "");
  git(root, "add", "package-lock.json");
  expect(check(root, "--staged").code).toBe(1);
}));

it("rebases both paths of a filename collision in a merged report", () => inTemp((root) => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "--object-format=sha1");
  const hash = git(repo, "hash-object", "-w", "--stdin", "--literally");
  const first = "src/cafe\u0301.txt";
  const second = "src/caf\u00e9.txt";
  write(repo, first, "contents\n");
  write(repo, second, "second contents\n");
  // On filesystems that normalize names, the index still contains both spellings.
  git(repo, "update-index", "--add", "--cacheinfo", `100644,${hash},${first}`);
  git(repo, "update-index", "--add", "--cacheinfo", `100644,${hash},${second}`);
  expect(check(root, "scan")).toMatchObject({
    code: 1, findings: [{ key: "issue.twins.unicode", path: `repo/${second}`, params: { other: `repo/${first}` } }],
  });
}));

it("rejects a missing root through the public workspace scanner", () => {
  const root = mkdtempSync(join(tmpdir(), "chous-integration-"));
  const result = lintWorkspace({ root: join(root, "missing") });
  return expect(result).rejects.toMatchObject({ code: "ENOENT" }).finally(() => rmSync(root, { recursive: true, force: true }));
});

it("checks only workspaces containing the edited file and identifies workspace paths", async () => {
  const container = mkdtempSync(join(tmpdir(), "chous-integration-"));
  try {
    const first = join(container, "first");
    const second = join(container, "second");
    write(first, "src/.DS_Store", "\0\0\0\u0001Bud1");
    write(second, "src/.DS_Store", "\0\0\0\u0001Bud1");
    const options = { workspaceRoots: [first, second], lang: "en" };
    const afterEdit = await checkWorkspaces({ ...options, editedFile: join(second, "src", "new.ts") });
    expect(afterEdit.issues.map(({ root }) => root)).toEqual([second]);
    expect(afterEdit.summary).toContain(second);
    expect(afterEdit.summary).not.toContain(first);
    expect((await checkWorkspaces({ ...options, editedFile: join(container, "outside.ts") })).issues).toEqual([]);
  } finally {
    rmSync(container, { recursive: true, force: true });
  }
});

it("accepts filenames after the end of options", () => inTemp((root) => {
  write(root, "-src/.DS_Store", "\0\0\0\u0001Bud1");
  const proc = spawnSync(process.execPath, ["--import", TSX, CLI, "--json", "-l", "en", "--", "-src/.DS_Store"], { cwd: root, encoding: "utf8" });
  expect(proc.status, proc.stderr).toBe(1);
  expect(JSON.parse(proc.stdout).findings).toMatchObject([{ path: "-src/.DS_Store" }]);
}));
