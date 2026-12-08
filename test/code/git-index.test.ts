import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { trackedPaths } from "../../src/vfs/git-index";
import { lintWorkspace } from "../../src/rules/lint";

function repo(files: Record<string, string>, forceAdd: string[], indexVersion?: number) {
  const root = mkdtempSync(join(tmpdir(), "chous-git-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  git("add", "-A");
  if (forceAdd.length) git("add", "-f", ...forceAdd);
  if (indexVersion) git("update-index", "--index-version", String(indexVersion));
  return root;
}

const FILES = {
  ".gitignore": "*.bak\nbuild/\nnode_modules/\n",
  "package.json": JSON.stringify({ name: "a", private: true }),
  "package.json.bak": JSON.stringify({ name: "a", private: true }),
  "src/deeply/nested/really/long-file-name.ts": "",
  "build/.DS_Store": "\u0000\u0000\u0000\u0001Bud1",
  "node_modules/left-pad/index.js": "",
};

describe("what git tracks", () => {
  it("reviews complete nested conflict markers from the index, within the repository's scope", async () => {
    const start = "<".repeat(7);
    const middle = "=".repeat(7);
    const end = ">".repeat(7);
    const block = [start + " HEAD", "ours", middle, "theirs", end + " branch"].join("\n");
    const root = repo({
      "indexed.txt": ["header", start + " HEAD", block, middle, end + " outer"].join("\r\n"),
      "incomplete.txt": [start + " HEAD", middle, start + " nested", end + " nested"].join("\n"),
      "tests/fixtures/example.txt": block,
      "worktree.txt": "clean",
    }, []);
    writeFileSync(join(root, "indexed.txt"), "clean");
    writeFileSync(join(root, "worktree.txt"), block);
    writeFileSync(join(root, "untracked.txt"), block);
    const { issues } = await lintWorkspace({ root });
    const markers = issues.filter((issue) => issue.message.key === "issue.leftover.conflictMarkers");
    expect(markers.map(({ verdict, details }) => [verdict, details]))
      .toEqual([["review", { files: [{ path: "indexed.txt", line: 2 }] }]]);
  });

  for (const version of [2, 3, 4]) {
    it(`reads index version ${version}`, () => {
      const root = repo(FILES, ["package.json.bak", "build/.DS_Store"], version);
      expect([...(trackedPaths(root) ?? [])].sort()).toEqual([".gitignore", "build/.DS_Store", "package.json", "package.json.bak", "src/deeply/nested/really/long-file-name.ts"]);
    });
  }

  it("reads the shared entries, additions and removals of a split index", async () => {
    const root = repo({ ".gitignore": "*.log\n", "keep.log": "keep", "removed.log": "gone" }, ["keep.log", "removed.log"]);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("update-index", "--split-index");
    git("rm", "--cached", "removed.log");
    writeFileSync(join(root, "new.log"), "new");
    git("add", "-f", "new.log");
    expect([...(trackedPaths(root) ?? [])].sort()).toEqual([".gitignore", "keep.log", "new.log"]);
    const findings = (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.leftover.ignoredTracked");
    expect(findings.map((i) => i.displayPath).sort()).toEqual(["keep.log", "new.log"]);
  });

  it.skipIf(process.platform === "win32")("keeps a literal backslash in an ignored but tracked POSIX path", async () => {
    const name = "keep\\this.log";
    const root = repo({ ".gitignore": "*.log\n", [name]: "keep" }, [name]);
    expect(trackedPaths(root)?.has(name)).toBe(true);
    const findings = (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.leftover.ignoredTracked");
    expect(findings.map((i) => i.displayPath)).toEqual([name]);
  });

  it("reports what is committed although .gitignore ignores it: an ignored directory once, honouring ! exceptions, not empty placeholders", async () => {
    const root = repo(
      { ".gitignore": "dist/\n*.log\n!keep.log\n/*.js\n", "package.json": JSON.stringify({ name: "a", private: true }), "dist/a.js": "a", "dist/b.js": "b", "x.log": "x", "keep.log": "", "fixtures/y.log": "", "src/app.js": "", "models/.gitignore": "*\n", "models/checkpoints/put_here": "" },
      ["dist/a.js", "dist/b.js", "x.log", "fixtures/y.log", "models/.gitignore", "models/checkpoints/put_here"],
    );
    const found = (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.leftover.ignoredTracked");
    expect(found.map((i) => [i.displayPath, (i.details?.files as string[]).length])).toEqual([["dist/", 2], ["x.log", 1]]);
  });

  it("checks what is committed, however .gitignore or a folder name would hide it; leaves untracked node_modules alone", async () => {
    const root = repo(FILES, ["package.json.bak", "build/.DS_Store"]);
    const paths = (await lintWorkspace({ root })).issues.map((i) => i.displayPath).sort();
    expect(paths).toContain("package.json.bak");
    expect(paths).toContain("build/.DS_Store");
    expect(paths.some((p) => p.startsWith("node_modules/"))).toBe(false);
  });

  it("reports tracked pnpm command shims in nested node_modules", async () => {
    // DesignHub v1.2.0 tracks a pnpm shim with this marker under packages/cli.
    // https://github.com/yakew7/DesignHub/blob/5b3c37c62ca95cb9704cb1e08dbd44622cfbd340/packages/cli/node_modules/.bin/vite
    // Its /node_modules ignore pattern only applies at the repository root.
    // https://github.com/yakew7/DesignHub/blob/5b3c37c62ca95cb9704cb1e08dbd44622cfbd340/.gitignore#L2
    // pnpm documents that it generates command shims in node_modules/.bin.
    // https://github.com/pnpm/pnpm/blob/main/pnpm/docs/settings/other.md#extendnodepath
    // Keep the generated marker and an executable target, using a fixture path.
    const shim = '#!/bin/sh\nexec node "$(dirname "$0")/../vite/bin/vite.js" "$@"\n'
      + '# cmd-shim-target=/checkout/packages/cli/node_modules/vite/bin/vite.js\n';
    const trackedShim = "packages/cli/node_modules/.bin/vite";
    const root = repo({
      ".gitignore": "/node_modules\n",
      "package.json": '{"name":"shim-test","private":true}',
      [trackedShim]: shim,
      "packages/handwritten/node_modules/.bin/vite": "#!/bin/sh\nexit 0\n",
      "tests/fixtures/cli/node_modules/.bin/vite": shim,
    }, []);
    const untrackedShim = join(root, "packages/local/node_modules/.bin/vite");
    mkdirSync(dirname(untrackedShim), { recursive: true });
    writeFileSync(untrackedShim, shim);

    expect(trackedPaths(root)?.has(trackedShim)).toBe(true);
    const artifacts = (await lintWorkspace({ root })).issues.filter((issue) => issue.message.key === "issue.leak.artifact");
    expect(artifacts.map(({ verdict, displayPath }) => [verdict, displayPath])).toEqual([["smell", "packages/cli/node_modules/"]]);
  });

  it("has nothing to say outside a repository", () => {
    expect(trackedPaths(mkdtempSync(join(tmpdir(), "chous-nogit-")))).toBeUndefined();
  });

  for (const split of [false, true]) {
    it(`compares gitlinks with the indexed declaration (split index: ${split})`, async () => {
      const root = repo({ ".gitignore": "external/\n" }, []);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
      const link = "external/a #b";
      const oid = "9e23925b8581d22033f07f1983587412d3761494";
      git("update-index", "--add", "--cacheinfo", `160000,${oid},${link}`);
      if (split) git("update-index", "--split-index");
      const check = async () => (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.leftover.undeclaredSubmodule");
      const config = join(root, ".gitmodules");
      writeFileSync(config, '[submodule "different.name"]\n PaTh = "external/a #b" ; comment\n');
      // The declaration only exists in the working tree.
      expect(await check()).toMatchObject([{ verdict: "smell", details: { files: [link] } }]);
      git("add", ".gitmodules");
      writeFileSync(config, '[submodule "other"]\n path = elsewhere\n');
      expect(await check()).toEqual([]);
      git("add", ".gitmodules");
      expect(await check()).toHaveLength(1);
      git("update-index", "--force-remove", link);
      expect(await check()).toEqual([]);
    });
  }

  it("withholds a missing-declaration finding when Git cannot parse the indexed .gitmodules", async () => {
    const root = repo({ ".gitmodules": "[invalid\n" }, []);
    execFileSync("git", ["update-index", "--add", "--cacheinfo", "160000,9e23925b8581d22033f07f1983587412d3761494,lib"], { cwd: root });
    expect((await lintWorkspace({ root })).issues.some((i) => i.message.key === "issue.leftover.undeclaredSubmodule")).toBe(false);
  });

  it("measures UTF-16 repository-relative index paths even before checkout", async () => {
    const root = repo({ ".gitignore": "deep/\n" }, []);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    const blob = git("hash-object", "-w", ".gitignore").toString().trim();
    const prefix = "deep/" + "a/".repeat(126);
    const short = prefix + "ab";
    const boundary = prefix + "a😀";
    const longer = prefix + "aaaa";
    for (const path of [short, boundary, longer]) git("update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
    const issues = (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.twins.longPath");
    expect(issues).toMatchObject([{ verdict: "review", details: { files: [
      { path: longer, units: 261 }, { path: boundary, units: 260 },
    ] } }]);
  });

  it("finds a gitlink outside a sparse index's checked-out directories", async () => {
    const root = repo({ "app/readme": "", "libraries/readme": "" }, []);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("update-index", "--add", "--cacheinfo", "160000,9e23925b8581d22033f07f1983587412d3761494,libraries/other");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "tree");
    git("sparse-checkout", "set", "--cone", "--sparse-index", "app");
    expect(git("ls-files", "--sparse").toString()).toContain("libraries/");
    const findings = (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.leftover.undeclaredSubmodule");
    expect(findings).toMatchObject([{ details: { files: ["libraries/other"] } }]);
  });

  it.runIf(process.platform !== "win32")("follows a tracked symlink that points inside the repository, never one that points out", async () => {
    const outside = mkdtempSync(join(tmpdir(), "chous-outside-"));
    writeFileSync(join(outside, ".DS_Store"), "\u0000\u0000\u0000\u0001Bud1");
    const root = mkdtempSync(join(tmpdir(), "chous-links-"));
    mkdirSync(join(root, "agents/rules"), { recursive: true });
    writeFileSync(join(root, "agents/rules/.DS_Store"), "\u0000\u0000\u0000\u0001Bud1");
    mkdirSync(join(root, ".cursor"));
    symlinkSync("../agents/rules", join(root, ".cursor/rules"));
    symlinkSync(outside, join(root, "elsewhere"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-A"], { cwd: root });
    const paths = (await lintWorkspace({ root })).issues.map((i) => i.displayPath);
    expect(paths).toContain(".cursor/rules/.DS_Store");
    expect(paths.some((p) => p.includes("elsewhere"))).toBe(false);
  });
});
