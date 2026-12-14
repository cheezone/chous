import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { lintWorkspace } from "../../src/rules/lint";
import { getT } from "../../src/i18n";
import { withGitChanges } from "../../src/vfs/git-changes";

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

it("compares findings within a changed manifest, including equal-count replacements and partial staging", () => inTemp((root) => {
  git(root, "init", "-q", "-b", "main");
  const manifest = (version: string, node: string) =>
    write(root, "package.json", JSON.stringify({ name: "demo", version, engines: { node } }));
  manifest("1.0.0", "^16");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  manifest("1.0.1", "^16");
  git(root, "add", ".");
  expect(check(root).code).toBe(1);
  for (const mode of ["--changed", "--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toEqual({ code: 0, findings: [] });
  }
  manifest("1.0.1", "^18");
  git(root, "add", ".");
  manifest("1.0.2", "^16");
  expect(check(root, "--changed=HEAD")).toEqual({ code: 0, findings: [] });
  expect(check(root, "--staged")).toMatchObject({
    code: 1, findings: [{ key: "issue.lifecycle.declared", params: { versions: "Node 18" } }],
  });
}));

it("does not offset a newly added smell with one fixed elsewhere", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".nvmrc", "16\n");
  write(root, "src/OldName.py", "");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, ".nvmrc", "24\n");
  write(root, "src/OtherName.py", "");
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({
      code: 1, findings: [{ key: "issue.contract.pythonModuleName", path: "src/OtherName.py", params: { count: 1, name: "OtherName" } }],
    });
  }
}));

it("subtracts old paths from grouped reviews and keeps the new count", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "src/old.ts", "a\n".repeat(1001));
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "src/old.ts", "a\n".repeat(1002));
  write(root, "src/new.ts", "b\n".repeat(1003));
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({
      code: 0, findings: [{ key: "issue.measure.longFiles", params: { count: 1 }, details: { files: [{ path: "src/new.ts", lines: 1003 }] } }],
    });
  }
}));

it("ignores a pre-existing conflict block even if the first marker moved", () => inTemp((root) => {
  git(root, "init", "-q");
  const block = "<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> branch\n";
  write(root, "src/old.txt", block);
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "src/old.txt", "header\n" + block);
  write(root, "src/new.txt", block);
  git(root, "add", ".");
  expect(check(root, "--staged")).toMatchObject({
    code: 0, findings: [{ key: "issue.leftover.conflictMarkers", details: { files: [{ path: "src/new.txt", line: 1 }] } }],
  });
}));

it("reports new copy groups without reporting a shrinking group or a shrinking set of root docs", () => inTemp((root) => {
  git(root, "init", "-q");
  for (const file of ["a", "b", "c", "d", "e"]) write(root, file + ".md", file);
  for (const file of ["one", "two", "three"]) write(root, "src/" + file + ".txt", "x".repeat(4096));
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  git(root, "rm", "-q", "e.md", "src/three.txt");
  for (const file of ["four", "five"]) write(root, "src/" + file + ".txt", "y".repeat(4096));
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({
      code: 0, findings: [{ key: "issue.measure.copies", params: { count: 1 }, details: { groups: [{ files: ["src/five.txt", "src/four.txt"] }] } }],
    });
  }
}));

it("uses the same artifact scope on both sides and checks newly declared builds", () => inTemp((root) => {
  git(root, "init", "-q");
  const build = '{"name":"demo","scripts":{"build":"compile"}}';
  write(root, "package.json", build);
  write(root, "dist/index.js", "built\n");
  write(root, "src/index.js", "before\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Has output");
  write(root, "src/index.js", "after\n");
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toEqual({ code: 0, findings: [] });
  }
  write(root, "package.json", '{"name":"demo"}');
  git(root, "add", ".");
  git(root, "commit", "-qm", "No build");
  write(root, "package.json", build);
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({ code: 1, findings: [{ key: "issue.leak.artifact", path: "dist/" }] });
  }
}));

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

it("keeps existing ignored files in explicit scans but reports only newly tracked ones in Git modes", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".gitignore", "ignored.txt\n");
  write(root, "src/ignored.txt", "before\n");
  git(root, "add", ".gitignore");
  git(root, "add", "-f", "src/ignored.txt");
  git(root, "commit", "-qm", "Base");
  write(root, "src/ignored.txt", "after\n");
  git(root, "add", "-f", "src/ignored.txt");
  expect(check(root, "src/ignored.txt")).toMatchObject({ code: 1, findings: [{ key: "issue.leftover.ignoredTracked", path: "src/ignored.txt" }] });
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toEqual({ code: 0, findings: [] });
  }
  write(root, ".gitignore", "*.txt\n");
  write(root, "src/new.txt", "new\n");
  git(root, "add", "-f", ".gitignore", "src/new.txt");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(root, mode)).toMatchObject({
      code: 1, findings: [{ key: "issue.leftover.ignoredTracked", path: "src/new.txt", details: { files: ["src/new.txt"] } }],
    });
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

it("keeps a child directory scan out of sibling findings", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, ".gitignore", "ignored.txt\n");
  write(root, "a/deep/changes.txt", "old\n");
  git(root, "add", "-f", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "a/deep/changes.txt", "new\n");
  write(root, "a/sibling/ignored.txt", "new\n");
  git(root, "add", "-f", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(join(root, "a/deep"), mode)).toEqual({ code: 0, findings: [] });
    expect(check(root, mode).code).toBe(1);
  }
}));

it("keeps ancestor attributes when checking a child directory", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "a/.gitattributes", "deep/** linguist-generated\n");
  write(root, "a/deep/firstFile.ts", "export const one = 1;\n");
  write(root, "a/deep/second-file.ts", "export const two = 2;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "a/deep/firstFile.ts", "export const one = 3;\n");
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(join(root, "a/deep"), mode)).toEqual({ code: 0, findings: [] });
  }
}));

it("checks the enclosing project's configuration without scanning sibling trees", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "package.json", '{"name":"workspace","private":true}');
  write(root, "pnpm-workspace.yaml", "packages: ['packages/*']\n");
  write(root, "packages/member/package.json", '{"name":"member"}');
  write(root, "packages/member/.nvmrc", "24\n");
  write(root, "packages/member/src/entry.ts", "export const one = 1;\n");
  write(root, "packages/member/sibling/.DS_Store", "\0\0\0\u0001Bud1");
  write(root, "packages/other/package.json", '{"name":"other"}');
  write(root, "packages/other/.nvmrc", "18\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "packages/member/src/entry.ts", "export const one = 2;\n");
  write(root, "packages/member/.nvmrc", "16\n");
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    const result = check(join(root, "packages/member/src"), mode);
    expect(result).toMatchObject({
      code: 1, findings: [{ key: "issue.lifecycle.ended", path: "packages/member/.nvmrc (Node 16)" }],
    });
    expect(result.findings).toHaveLength(1);
  }
  write(root, "packages/member/.nvmrc", "24\n");
  const source = join(root, "packages/member/src");
  expect(check(source, "--changed=HEAD")).toEqual({ code: 0, findings: [] });
  expect(check(source, "--staged")).toMatchObject({
    code: 1, findings: [{ key: "issue.lifecycle.ended", path: "packages/member/.nvmrc (Node 16)" }],
  });
}));

it("does not fail a scoped workspace scan over an unrelated sibling name collision", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "package.json", '{"name":"root","private":true}');
  write(root, "pnpm-workspace.yaml", "packages: ['packages/*']\n");
  write(root, "packages/a/package.json", '{"name":"member-a"}');
  write(root, "packages/b/package.json", '{"name":"duplicate"}');
  write(root, "packages/c/package.json", '{"name":"duplicate"}');
  write(root, "packages/a/src/item.ts", "export const item = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "packages/a/src/item.ts", "export const item = 2;\n");
  git(root, "add", ".");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(join(root, "packages/a/src"), mode)).toEqual({ code: 0, findings: [] });
    expect(check(root, mode)).toEqual({ code: 0, findings: [] });
  }
  write(root, "packages/a/package.json", '{"name":"duplicate"}');
  git(root, "add", "packages/a/package.json");
  for (const mode of ["--changed=HEAD", "--staged"]) {
    expect(check(join(root, "packages/a/src"), mode).findings).toMatchObject([{
      key: "issue.workspace.duplicateNames",
      details: { files: ["packages/a/package.json", "packages/b/package.json", "packages/c/package.json"] },
    }]);
  }
}));

it("keeps separate Node and Python configuration ancestors", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "project/src/deep/file.ts", "export const value = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "project/src/deep/file.ts", "export const value = 2;\n");
  write(root, "project/.nvmrc", "16\n");
  write(root, "project/src/.python-version", "3.8\n");
  git(root, "add", ".");
  expect(check(join(root, "project/src/deep"), "--staged").findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: "issue.lifecycle.ended", path: "project/.nvmrc (Node 16)" }),
    expect.objectContaining({ key: "issue.lifecycle.ended", path: "project/src/.python-version (Python 3.8)" }),
  ]));
}));

it("does not report an overridden parent Node pin when inheriting Python from it", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "project/src/.nvmrc", "24\n");
  write(root, "project/src/deep/file.ts", "export const value = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "project/src/deep/file.ts", "export const value = 2;\n");
  write(root, "project/.nvmrc", "16\n");
  write(root, "project/.python-version", "3.8\n");
  git(root, "add", ".");
  const { findings } = check(join(root, "project/src/deep"), "--staged");
  expect(findings.map(({ path }: { path: string }) => path)).toEqual(["project/.python-version (Python 3.8)"]);
}));

it("finds conflict markers in the staged blob after the working copy is cleaned", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "src/file.txt", "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "Base");
  write(root, "src/file.txt", "<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> branch\n");
  git(root, "add", ".");
  write(root, "src/file.txt", "clean\n");
  expect(check(root, "--staged").findings).toMatchObject([{ key: "issue.leftover.conflictMarkers", details: { files: [{ path: "src/file.txt", line: 1 }] } }]);
}));

it("keeps out-of-scope blobs off disk and bounds the local copy of a large staged blob", async () => {
  const root = mkdtempSync(join(tmpdir(), "chous-stage-size-"));
  try {
    git(root, "init", "-q");
    write(root, "untouched/asset.bin", "omitted from the snapshot\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "Base");
    write(root, "package.json", '{"name":"example"}');
    write(root, "large.dat", "header\n");
    const bytes = 51 * 1024 * 1024;
    truncateSync(join(root, "large.dat"), bytes);
    git(root, "add", ".");
    let scratch: string | undefined;
    const result = await withGitChanges(root, "staged", undefined, getT("en").t, async ({ gitRoot, current, relevantDirs }) => {
      const { root: contentsRoot, gitIndex } = current;
      scratch = contentsRoot;
      expect(existsSync(join(contentsRoot, "untouched", "asset.bin"))).toBe(false);
      expect(statSync(join(contentsRoot, "large.dat")).size).toBeLessThan(bytes);
      expect(gitIndex?.blobs?.get("large.dat")?.size).toBe(bytes);
      return lintWorkspace({ root: contentsRoot, gitRoot, relevantDirs, gitIndex });
    });
    expect(scratch && existsSync(scratch)).toBe(false);
    expect(result.issues).toMatchObject([{ displayPath: "large.dat", message: { key: "issue.measure.hugeFile", params: { size: 51 } } }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

it("reports old agent hook commands as removed and leaves their settings in place", () => inTemp((root) => {
  write(root, ".claude/settings.json", '{"hooks":{}}');
  const result = spawnSync(process.execPath, ["--import", TSX, CLI, "claude", "install", "-l", "en"], { cwd: root, encoding: "utf8" });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Built-in agent hooks were removed");
  expect(statSync(join(root, ".claude/settings.json")).size).toBe('{"hooks":{}}'.length);
}));

it("returns an incomplete JSON report when an existing Git index cannot be read", () => inTemp((root) => {
  git(root, "init", "-q");
  write(root, "README.md", "hello\n");
  git(root, "add", ".");
  write(root, ".git/index", "unreadable index header");
  const result = spawnSync(process.execPath, ["--import", TSX, CLI, "--json", "-l", "en"], { cwd: root, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ incomplete: true, scanErrors: [{ detail: "Unreadable or unsupported Git index" }] });
  const terminal = spawnSync(process.execPath, ["--import", TSX, CLI, "-l", "en"], { cwd: root, encoding: "utf8" });
  expect(terminal.status).toBe(2);
  expect(terminal.stdout).toContain("Scan incomplete.");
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

it("accepts filenames after the end of options", () => inTemp((root) => {
  write(root, "-src/.DS_Store", "\0\0\0\u0001Bud1");
  const proc = spawnSync(process.execPath, ["--import", TSX, CLI, "--json", "-l", "en", "--", "-src/.DS_Store"], { cwd: root, encoding: "utf8" });
  expect(proc.status, proc.stderr).toBe(1);
  expect(JSON.parse(proc.stdout).findings).toMatchObject([{ path: "-src/.DS_Store" }]);
}));
