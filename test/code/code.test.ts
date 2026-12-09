import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { readdirSync } from "node:fs";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");
const CLI_PATH = resolve(PROJECT_ROOT, "src/cli.ts");
const FIXTURES = resolve(PROJECT_ROOT, "test/fixtures");

function runCli(cwd: string, verbose = false) {
  const args = ["--import", "tsx", CLI_PATH, "--no-color", "-l", "en", ...(verbose ? ["-v"] : [])];
  const proc = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", COLUMNS: "200" },
  });
  return { code: proc.status, stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
}

function fixtures(kind: "pass" | "fail"): string[] {
  return readdirSync(resolve(FIXTURES, kind), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** What each failing fixture must report, as [what, where] — failing for the wrong reason is a bug. */
const EXPECTED: Record<string, Array<[string, string]>> = {
  eol: [
    ["Node 16 reached end of life on 2023-09-11", ".nvmrc"],
    ["Python 2.7 reached end of life on 2020-01-01", "Dockerfile"],
    ["Vue 2 reached end of life on 2023-12-31", "package.json"],
  ],
  garbage: [
    ["moment", "package.json"],
    ["node-sass 9.0.0, marked deprecated in the lockfile", "package.json"],
  ],
  js: [["mixed naming styles", "src/"]],
  monorepo: [
    ["Workspace manifests request different majors of zod (3, 4)", "packages/ui/package.json"],
    ["Workspace manifests request different majors of zod (3, 4)", "package.json"],
    ["Workspace manifests request different majors of zod (3, 4)", "apps/web/package.json"],
    ["a package-local lockfile or workspace file", "apps/web/pnpm-lock.yaml"],
  ],
  "workspace-names": [
    ["Two workspace packages declare the same name ax-code", "packages/ax-code/package.json"],
    ["Two workspace packages declare the same name ax-code", "packages/integration-vscode/package.json"],
  ],
};

/** The report's smells as [what, where]: the headline, then the places framed under it. */
function smells(stdout: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let what: string | undefined;
  for (const line of stdout.split("\n")) {
    if (/^  [×⚠] /.test(line)) what = line.startsWith("  ×") ? line.slice(4).trim() : undefined;
    else if (what !== undefined) {
      const m = /^   [╭├╰]─\[(.+?)\](?: {2,}.*)?$/.exec(line);
      if (m) out.push([what, m[1]!]);
    }
    if (!line.startsWith(" ") && line) what = undefined;
  }
  return out;
}

describe("fixtures that match the taste", () => {
  for (const name of fixtures("pass")) {
    it(name, () => {
      const r = runCli(resolve(FIXTURES, "pass", name));
      if (r.code !== 0) console.log(r.stdout, r.stderr);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("No findings from chous's automated checks");
    });
  }
});

describe("fixtures that break the taste", () => {
  for (const name of fixtures("fail")) {
    it(name, () => {
      const r = runCli(resolve(FIXTURES, "fail", name));
      expect(r.code, r.stdout + r.stderr).toBe(1);
      const expected = EXPECTED[name];
      expect(expected, `add an EXPECTED entry for fail/${name}`).toBeDefined();
      // Every smell, as what and where, must be expected — nothing more.
      const found = smells(r.stdout);
      for (const [what, where] of expected!) expect(found.some(([w, p]) => w.includes(what) && p === where), `${what} @ ${where}`).toBe(true);
      expect(found, "unexpected findings").toHaveLength(expected!.length);
    });
  }
});
