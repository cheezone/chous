import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");
const CLI_PATH = resolve(PROJECT_ROOT, "src/cli.ts");
const PASS_JS = resolve(PROJECT_ROOT, "test/fixtures/pass/js");
// By URL: a folder outside the project cannot resolve the package by name.
const TSX = import.meta.resolve("tsx");

function runCli(args: string[], cwd = PASS_JS) {
  const proc = spawnSync(process.execPath, ["--import", TSX, CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", COLUMNS: "200" },
  });
  return { code: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
}

describe("cli", () => {
  it("scopes --changed to the Git merge base and working-tree paths", () => {
    const root = mkdtempSync(join(tmpdir(), "chous-changed-"));
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const junk = "\0\0\0\u0001Bud1";
    const write = (folder: string, name: string, content: string) => {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, name), content);
    };
    const check = (arg: string, cwd = root) => runCli([arg, "--json", "-l", "en"], cwd);
    const paths = (result: ReturnType<typeof runCli>) => {
      expect([0, 1], result.stderr).toContain(result.code);
      expect(result.stderr).toBe("");
      return (JSON.parse(result.stdout).findings as { path: string }[]).map((finding) => finding.path).sort();
    };
    try {
      git("init", "-q", "-b", "main");
      write(".", ".gitignore", "ignored/\n/git.exe\n");
      write(".", ".gitattributes", "clean/.DS_Store filter=chous-test\n");
      write("old", ".DS_Store", junk);
      write("old", "note.txt", "before");
      write("clean", ".DS_Store", "ordinary file");
      write("with space [1]", "note.txt", "before");
      git("add", ".");
      git("commit", "-qm", "Base");
      const base = git("rev-parse", "HEAD");
      expect(paths(check("--changed=HEAD"))).toEqual([]);
      expect(paths(check("--changed"))).toEqual([]);

      git("switch", "-qc", "feature");
      write("with space [1]", ".DS_Store", junk);
      git("add", ".");
      git("commit", "-qm", "Feature");
      git("switch", "-q", "main");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      write("old", "note.txt", "change only on the target branch");
      git("add", "old/note.txt");
      git("commit", "-qm", "Target branch");
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"));
      git("switch", "-q", "feature");
      expect(git("merge-base", "HEAD", "origin/HEAD")).toBe(base);
      write("clean", ".DS_Store", junk);
      write("untracked", ".DS_Store", junk);
      write("ignored", ".DS_Store", junk);
      // Path selection should work even when the configured filter is unavailable.
      git("config", "filter.chous-test.process", "chous-test-filter-unavailable");
      git("config", "filter.chous-test.required", "true");
      const expected = ["clean/.DS_Store", "untracked/.DS_Store", "with space [1]/.DS_Store"];
      expect(paths(check("--changed"))).toEqual(expected);
      expect(paths(check("--changed=main"))).toEqual([...expected, "old/.DS_Store"].sort());
      if (process.platform === "win32") {
        write(".", "git.exe", "not Git");
        expect(paths(check("--changed"))).toEqual(expected);
      }
      expect(paths(check("--changed=HEAD"))).toEqual(["clean/.DS_Store", "untracked/.DS_Store"]);
      write("with space [1]/new", ".DS_Store", junk);
      expect(paths(check("--changed", join(root, "with space [1]")))).toEqual([
        "with space [1]/.DS_Store", "with space [1]/new/.DS_Store",
      ]);
      expect(check("--changed=missing").code).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks the staged snapshot without changing the working tree or index", () => {
    const root = mkdtempSync(join(tmpdir(), "chous-staged-"));
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    const config = join(root, ".nvmrc");
    try {
      git("init", "-q", "-b", "main");
      expect(runCli(["--staged", "--json"], root).code).toBe(0);
      writeFileSync(config, "16\n");
      writeFileSync(join(root, ".gitattributes"), ".nvmrc filter=chous-test\n");
      git("add", ".nvmrc", ".gitattributes");
      const index = readFileSync(join(root, ".git", "index"));
      git("config", "filter.chous-test.smudge", "chous-test-filter-unavailable");
      git("config", "filter.chous-test.required", "true");
      writeFileSync(config, "24\n");
      writeFileSync(join(root, ".node-version"), "14\n");
      const staged = runCli(["--staged", "--json", "-l", "en"], root);
      expect(staged.code, staged.stderr).toBe(1);
      expect(JSON.parse(staged.stdout).findings.map((f: { path: string }) => f.path)).toEqual([".nvmrc (Node 16)"]);
      expect(readFileSync(config, "utf8")).toBe("24\n");
      expect(readFileSync(join(root, ".git", "index"))).toEqual(index);
      expect(runCli(["--staged", "--changed"], root).code).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lints the current directory with no config", () => {
    const r = runCli(["-l", "en"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Taste: base · js");
    expect(r.stdout).toContain("chous manifesto");
    expect(r.stdout).toContain("chous rules");
  });

  it.each(["en", "zh"])("makes the review guides discoverable in %s", (lang) => {
    const help = runCli(["--help", "-l", lang]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("chous scan [dir]");
    const data = runCli(["--json", "-l", lang]);
    expect(data.code).toBe(0);
    const { guides, feedback, findings } = JSON.parse(data.stdout);
    expect(findings).toEqual([]);
    expect(feedback).toEqual({
      issue: "https://github.com/cheezone/chous/issues/new",
      pullRequest: "https://github.com/cheezone/chous/compare",
    });
    const report = runCli(["-l", lang]).stdout;
    for (const url of [feedback.issue, feedback.pullRequest]) {
      expect(help.stdout).toContain(url);
      expect(report).toContain(url);
    }
    for (const doc of ["manifesto", "rules"]) {
      expect(help.stdout).toContain(`chous ${doc}`);
      expect(guides[doc]).toBe(`chous ${doc}`);
      const result = runCli([doc, "-l", lang]);
      expect(result.code).toBe(0);
      const name = doc + (lang === "zh" ? ".zh.md" : ".md");
      expect(result.stdout).toBe(readFileSync(join(PROJECT_ROOT, "docs", name), "utf8"));
    }
  });

  it("speaks Chinese", () => {
    const r = runCli(["-l", "zh"]);
    expect(r.stdout).toContain("品味：base · js");
  });

  it("explains why in the output language", () => {
    const garbage = resolve(PROJECT_ROOT, "test/fixtures/fail/garbage");
    const zh = runCli(["-l", "zh", "-v"], garbage).stdout;
    const en = runCli(["-l", "en", "-v"], garbage).stdout;
    // Headline, then the reason, then the places, then what to do.
    expect(zh).toMatch(/× moment\n {4}维护者称它为处于维护模式的遗留项目。\n[\s\S]*?\n {2}建议：先把日期处理代码迁到 Day\.js、date-fns 或 Temporal/);
    expect(zh).toContain("  参考：https://momentjs.com/docs/#/-project-status/");
    expect(en).toMatch(/× moment\n {4}Its maintainers call it a legacy project in maintenance mode\.\n[\s\S]*?\n {2}help: Move the date-handling code to Day\.js, date-fns, or Temporal/);
  });

  it("speaks JSON to agents: every finding with its verdict, taste and sources", () => {
    const eol = resolve(PROJECT_ROOT, "test/fixtures/fail/eol");
    const r = runCli(["-l", "en", "--json"], eol);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.stdout);
    expect(report.counts.smells).toBeGreaterThan(0);
    const node = report.findings.find((f: { path: string }) => f.path === ".nvmrc (Node 16)");
    expect(node).toMatchObject({ verdict: "smell", value: "modernity", key: "issue.lifecycle.ended", sources: ["https://github.com/nodejs/Release/blob/main/schedule.json"] });
  });

  it("gives different actions for an old workflow runtime, engines range, and ESLint dependency", () => {
    const root = mkdtempSync(join(tmpdir(), "chous-lifecycle-advice-"));
    try {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "release.yml"), "jobs:\n  release:\n    steps:\n      - uses: actions/setup-node@v7\n        with:\n          node-version: 16\n");
      writeFileSync(join(root, "package.json"), JSON.stringify({ engines: { node: "16.x" }, devDependencies: { eslint: "^8.57.0" } }));
      const result = runCli(["-l", "zh"], root);
      expect(result.code, result.stderr).toBe(1);
      expect(result.stdout).toContain("╰─[.github/workflows/release.yml]\n  建议：查 Node.js 发布计划");
      expect(result.stdout).toContain("╰─[package.json (engines.node)]\n  建议：先用仍在维护的 Node.js 版本跑测试");
      expect(result.stdout).toContain("╰─[package.json]\n  建议：先确认插件支持哪个仍在维护的 ESLint 版本");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shows a scoped deprecated dependency's name once in the text report", () => {
    const root = mkdtempSync(join(tmpdir(), "chous-scoped-dep-"));
    const dependencies = { "@msgpack/msgpack": "3.0.0-beta2" };
    try {
      writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }));
      writeFileSync(join(root, "package-lock.json"), JSON.stringify({
        lockfileVersion: 3,
        packages: { "": { dependencies }, "node_modules/@msgpack/msgpack": { version: "3.0.0-beta2", deprecated: "too old" } },
      }));
      const { stdout } = runCli(["-l", "zh"], root);
      expect(stdout).toMatch(/× @msgpack\/msgpack 3\.0\.0-beta2[^\n]*\n[^\n]*too old[^\n]*\n {3}╰─\[package\.json\]\n/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("only ships English and Chinese", () => {
    const r = runCli(["-l", "ja"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("supported: en / zh / auto");
  });

  it.each([["--config", "x"], ["--preset", "antfu"], ["--strict"]])("has no %s option", (...args) => {
    const r = runCli(["-l", "en", ...args]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`Unknown argument: ${args[0]}`);
  });

  it("rejects conflicting warning flags", () => {
    const r = runCli(["-l", "en", "--ignore-warnings", "--fail-on-warnings"]);
    expect(r.code).toBe(2);
  });
});

describe.each(["claude", "cursor"] as const)("%s hook installation", (agent) => {
  const file = agent === "claude" ? "settings.json" : "hooks.json";
  const stopEvent = agent === "claude" ? "Stop" : "stop";
  const install = (dir: string) => runCli([agent, "install", "-l", "en"], dir);

  it("preserves custom commands, hook options and top-level settings", () => {
    const dir = mkdtempSync(join(tmpdir(), "chous-hook-"));
    try {
      const folder = join(dir, "." + agent);
      mkdirSync(folder);
      const path = join(folder, file);
      const custom = { type: "command", command: `npx chous ${agent} stop && ./after-stop.sh` };
      const managed = { type: "command", command: `bunx chous ${agent} stop -l auto`, timeout: 25 };
      const entries = [custom, managed];
      const stop = agent === "claude" ? [{ matcher: "", hooks: entries }] : entries;
      writeFileSync(path, JSON.stringify({ custom: "keep", hooks: { [stopEvent]: stop } }));
      expect(install(dir).code).toBe(0);
      const first = readFileSync(path, "utf8");
      const result = JSON.parse(first);
      expect(result.custom).toBe("keep");
      if (agent === "claude") expect(result.hooks.Stop).toHaveLength(1);
      const hooks = agent === "claude" ? result.hooks.Stop[0].hooks : result.hooks.stop;
      expect(hooks).toEqual([custom, { ...managed, command: `npx chous ${agent} stop -l auto` }]);
      expect(install(dir).code).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves unreadable JSON and invalid hook structures intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "chous-hook-"));
    try {
      const folder = join(dir, "." + agent);
      mkdirSync(folder);
      const path = join(folder, file);
      for (const raw of ['{"model":"sonnet",}', "null", JSON.stringify({ hooks: { [stopEvent]: "invalid" } })]) {
        writeFileSync(path, raw);
        const result = install(dir);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(file);
        expect(readFileSync(path, "utf8")).toBe(raw);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plurals", () => {
  it("says one file, two files", async () => {
    const { getT } = await import("../../src/i18n");
    const { t } = getT("en");
    expect(t("issue.measure.copies", { count: 1 })).toMatch(/^1 set of identical files/);
    expect(t("issue.measure.copies", { count: 2 })).toMatch(/^2 sets of identical files/);
    expect(t("issue.measure.flatDirs", { count: 1, limit: 50 })).toMatch(/^1 directory holds/);
    expect(t("issue.measure.flatDirs", { count: 3, limit: 50 })).toMatch(/^3 directories hold/);
  });
});

describe("colors", () => {
  it("uses 24-bit color where the terminal says so, and the nearest of 256 elsewhere", async () => {
    const { createColorizer, supportsTruecolor } = await import("../../src/color");
    expect(createColorizer({ enabled: true, truecolor: true }).smell("x")).toBe("\u001b[38;2;225;80;80;1mx\u001b[0m");
    expect(createColorizer({ enabled: true, truecolor: false }).smell("x")).toBe("\u001b[38;5;167;1mx\u001b[0m");
    expect(createColorizer({ enabled: false }).smell("x")).toBe("x");
    expect(supportsTruecolor({ COLORTERM: "truecolor" })).toBe(true);
    expect(supportsTruecolor({ TERM: "xterm-256color" })).toBe(false);
  });
});

describe("a folder of repositories", () => {
  it("fails when the scan root is missing or is a file", () => {
    for (const target of ["does-not-exist", "package.json"]) {
      const result = runCli(["scan", target, "--json"]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(target);
      expect(result.stdout).toBe("");
    }
    expect(runCli(["scan", "--json", ".", "extra"]).code).toBe(2);
  });

  it("checks each repository as git sees it, in one report", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "chous-repos-"));
    for (const repo of ["web", "api"]) {
      const root = join(dir, repo);
      mkdirSync(join(root, "build"), { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: root });
      writeFileSync(join(root, ".nvmrc"), "16\n");
      writeFileSync(join(root, ".gitignore"), "build/\n");
      writeFileSync(join(root, "build/out.js"), "x\n");
      spawnSync("git", ["add", "-f", ".gitignore", ".nvmrc", "build/out.js"], { cwd: root });
    }
    const r = runCli(["-l", "en", "--json"], dir);
    const paths = (JSON.parse(r.stdout).findings as Array<{ path: string }>).map((f) => f.path).sort();
    // Only a repository's own index knows build/out.js is committed.
    expect(paths).toEqual(["api/.nvmrc (Node 16)", "api/build/", "web/.nvmrc (Node 16)", "web/build/"]);
    const text = runCli(["-l", "en", "--no-color"], dir).stdout;
    expect(text.match(/× Node 16/g)).toHaveLength(1);
    expect(text).toContain("╭─[api/.nvmrc]\n   ╰─[web/.nvmrc]\n  help:");
  });

  it("checks the folder's own files too, and follows no link to a repository", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "chous-outer-"));
    writeFileSync(join(dir, ".chous"), "{}\n");
    const root = join(dir, "repo");
    mkdirSync(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".nvmrc"), "16\n");
    if (process.platform !== "win32") symlinkSync(root, join(dir, "alias"), "dir");
    const paths = (JSON.parse(runCli(["-l", "en", "--json"], dir).stdout).findings as Array<{ path: string }>).map((f) => f.path).sort();
    expect(paths).toEqual([".chous", "repo/.nvmrc (Node 16)"]);
  });

  it("treats an independent repository under a workspace glob as its own project", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "chous-workspace-repo-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "outer", private: true }));
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    const root = join(dir, "packages/inner");
    mkdirSync(root, { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "inner", packageManager: "pnpm@10.0.0", dependencies: { moment: "2" } }));
    const { findings } = JSON.parse(runCli(["--json"], dir).stdout);
    expect(findings.map((f: { key: string }) => f.key)).toEqual(["issue.deps.obsolete"]);
  });

  it.skipIf(process.platform === "win32")("preserves literal backslashes in repository names", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "chous-repo-name-"));
    const name = "repo\\[one]";
    const root = join(dir, name);
    mkdirSync(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, ".nvmrc"), "16\n");
    const report = JSON.parse(runCli(["--json"], dir).stdout);
    expect(report.findings.map((f: { path: string }) => f.path)).toEqual([`${name}/.nvmrc (Node 16)`]);
  });

  it("keeps scan results and grouped paths identical across option positions and directory spellings", async () => {
    const { mkdtempSync, mkdirSync, realpathSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "chous-scan-")));
    const root = join(dir, "app");
    mkdirSync(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, "a.woff"), "x".repeat(5000));
    writeFileSync(join(root, "b.woff"), "x".repeat(5000));
    const reference = runCli(["-l", "en", "--json"], dir);
    const report = JSON.parse(reference.stdout);
    const fromElsewhere = runCli(["scan", "--json", "-l", "en", dir]);
    expect(fromElsewhere.code).toBe(reference.code);
    expect(JSON.parse(fromElsewhere.stdout)).toEqual(report);
    for (const target of [[], ["."], [dir]]) {
      for (const args of [["--json", "-l", "en", "scan", ...target], ["scan", ...target, "-l", "en", "--json"]]) {
        const run = runCli(args, dir);
        expect(run.code).toBe(reference.code);
        expect(JSON.parse(run.stdout)).toEqual(report);
      }
    }
    const copies = report.findings.find((f: { key: string }) => f.key === "issue.measure.copies");
    expect(copies.details).toEqual({ groups: [{ files: ["app/a.woff", "app/b.woff"], bytes: 5000 }] });
  });
});

