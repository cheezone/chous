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
  it("lints the current directory with no config", () => {
    const r = runCli(["-l", "en"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Taste: base · js");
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
    expect(zh).toMatch(/× moment\n {4}维护者称它为处于维护模式的遗留项目。\n[\s\S]*?\n {2}help: dayjs \/ date-fns \/ Temporal\n/);
    expect(en).toMatch(/× moment\n {4}Its maintainers call it a legacy project in maintenance mode\.\n[\s\S]*?\n {2}help: dayjs \/ date-fns \/ Temporal\n/);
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
    expect(text).toContain("├─[web/.nvmrc]");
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

