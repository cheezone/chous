import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lintWorkspace } from "../../src/rules/lint";
import { declaredNotOurs } from "../../src/vfs/gitattributes";
import { personalExcludes, tracked } from "../../src/vfs/git-index";

const fixtures: string[] = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "chous-git-platform-"));
  fixtures.push(dir);
  return dir;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Git repository compatibility", () => {
  it("reads a SHA-256 index in a linked worktree", async () => {
    const dir = fixture();
    const root = join(dir, "main");
    const linked = join(dir, "linked");
    git(dir, "init", "-q", "--object-format=sha256", root);
    const commit = (...args: string[]) => git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "fixture", ...args);
    commit("--allow-empty");
    git(root, "update-index", "--add", "--cacheinfo", `160000,${git(root, "rev-parse", "HEAD")},missing-submodule`);
    commit();
    git(root, "worktree", "add", "-q", "--detach", linked);
    expect(git(linked, "ls-files", "--stage")).toEqual(git(root, "ls-files", "--stage"));
    for (const checkout of [root, linked]) {
      const { issues } = await lintWorkspace({ root: checkout });
      expect(issues.find((issue) => issue.message.key === "issue.leftover.undeclaredSubmodule")?.details?.files)
        .toEqual(["missing-submodule"]);
    }
  });

  it("uses Git's case sensitivity for ignored tracked files", async () => {
    const root = fixture();
    git(root, "init", "-q");
    git(root, "config", "core.ignoreCase", "false");
    writeFileSync(join(root, ".gitignore"), "/sample.txt\n");
    writeFileSync(join(root, "Sample.txt"), "data\n");
    git(root, "add", ".gitignore", "Sample.txt");
    for (const ignoreCase of [false, true]) {
      git(root, "config", "core.ignoreCase", String(ignoreCase));
      const checked = spawnSync("git", ["check-ignore", "--no-index", "--", "Sample.txt"], { cwd: root });
      expect(checked.status).toBe(ignoreCase ? 0 : 1);
      const { issues } = await lintWorkspace({ root });
      expect(issues.some((issue) => issue.message.key === "issue.leftover.ignoredTracked")).toBe(ignoreCase);
    }
  });

  it("reads a Git index with a deliberately omitted checksum", () => {
    const root = fixture();
    git(root, "init", "-q", "--object-format=sha1");
    writeFileSync(join(root, "file.txt"), "data\n");
    git(root, "-c", "index.skipHash=true", "add", "file.txt");
    expect(readFileSync(join(root, ".git/index")).subarray(-20)).toEqual(Buffer.alloc(20));
    expect([...tracked(root)?.files ?? []]).toEqual(["file.txt"]);
  });

  it.each(["sha1", "sha256"])("identifies the tracked empty blob in a %s index independently of worktree bytes", (objectFormat) => {
    const root = fixture();
    git(root, "init", "-q", `--object-format=${objectFormat}`);
    writeFileSync(join(root, "nonempty.txt"), "data\n");
    writeFileSync(join(root, "empty.txt"), "");
    git(root, "add", "empty.txt", "nonempty.txt");
    writeFileSync(join(root, "nonempty.txt"), "");
    writeFileSync(join(root, "empty.txt"), "new unstaged data\n");
    expect(tracked(root)?.emptyFiles).toEqual(new Set(["empty.txt"]));
  });

  it("reads core.excludesFile from an included global config", () => {
    const dir = fixture();
    const root = join(dir, "repo");
    mkdirSync(root);
    git(root, "init", "-q");
    const global = join(dir, "gitconfig");
    const included = join(dir, "included");
    const exclude = join(dir, "ignore");
    writeFileSync(exclude, "/large.py\n");
    git(root, "config", "--file", included, "core.excludesFile", exclude.replaceAll("\\", "/"));
    git(root, "config", "--file", global, "include.path", "included");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const checked = spawnSync("git", ["check-ignore", "--no-index", "--", "large.py"], { cwd: root, env });
    expect(checked.status).toBe(0);
    expect(personalExcludes(root, env)).toContain("/large.py");
  });

  it("keeps matching gitdir includes and skips unrelated literal prefixes", () => {
    // On macOS the temporary checkout can be reached through /var and /private/var.
    const dir = realpathSync(fixture());
    const root = join(dir, "repo");
    mkdirSync(root);
    git(root, "init", "-q");
    const global = join(dir, "gitconfig");
    const included = join(dir, "included");
    const excluded = join(dir, "ignore");
    writeFileSync(excluded, "/large.py\n");
    git(root, "config", "--file", included, "core.excludesFile", excluded.replaceAll("\\", "/"));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: global };
    const unrelated = join(dir, "unrelated").replaceAll("\\", "/") + "/";
    // Git chooses the spelling of the parent path in a temporary directory.
    // Match the Git directory suffix to exercise the native fallback on each host.
    for (const [pattern, matches] of [[unrelated, false], ["**/repo/.git", true]] as const) {
      writeFileSync(global, `[includeIf "gitdir/i:${pattern}"]\n\tpath = included\n`);
      const check = spawnSync("git", ["check-ignore", "--no-index", "--", "large.py"], { cwd: root, env });
      expect(check.status).toBe(matches ? 0 : 1);
      expect(personalExcludes(root, env).includes("/large.py")).toBe(matches);
    }
  });

  it("reads quoted patterns in repository attributes", () => {
    const root = fixture();
    git(root, "init", "-q");
    const text = '"copy of source/**" linguist-vendored\n';
    writeFileSync(join(root, ".gitattributes"), text);
    const path = "copy of source/a.js";
    expect(git(root, "check-attr", "linguist-vendored", "--", path)).toBe(`${path}: linguist-vendored: set`);
    expect(declaredNotOurs(new Map([[".gitattributes", text]]))(path)).toBe(true);
  });

  it("resolves root attribute macros and later overrides", () => {
    const root = fixture();
    git(root, "init", "-q");
    const text = "[attr]external linguist-generated\ncopied/** external\ncopied/edited.js -linguist-generated\n";
    writeFileSync(join(root, ".gitattributes"), text);
    const declared = declaredNotOurs(new Map([[".gitattributes", text]]));
    for (const [path, expected] of [["copied/a.js", true], ["copied/edited.js", false]] as const) {
      expect(git(root, "check-attr", "linguist-generated", "--", path))
        .toBe(`${path}: linguist-generated: ${expected ? "set" : "unset"}`);
      expect(declared(path)).toBe(expected);
    }
  });

  it("reads attributes after 1000 declarations", () => {
    const root = fixture();
    git(root, "init", "-q");
    const path = "src/file.js";
    const text = Array.from({ length: 1000 }, (_, i) => `path-${i} linguist-vendored\n`).join("")
      + `${path} linguist-vendored\n`;
    writeFileSync(join(root, ".gitattributes"), text);
    expect(git(root, "check-attr", "linguist-vendored", "--", path)).toBe(`${path}: linguist-vendored: set`);
    expect(declaredNotOurs(new Map([[".gitattributes", text]]))(path)).toBe(true);
  });
});
