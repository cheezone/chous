import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintWorkspace } from "../../src/rules/lint";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function check(file: string, code: string, classmap: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "chous-composer-"));
  roots.push(root);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", file), `<?php\n${code}\n`);
  writeFileSync(join(root, "composer.json"), JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" }, classmap } }));
  return (await lintWorkspace({ root })).issues.filter((i) => i.message.key === "issue.contract.psr4FileName");
}

it("reads PHP declarations independently of newlines and ignores commented classes", async () => {
  expect(await check("Wrong.php", "namespace App; class Right {}")).toHaveLength(1);
  expect(await check("helpers.php", "namespace App;\n/*\nclass Imaginary {}\n*/\nfunction helper() {}")).toHaveLength(0);
});

it("only applies the PSR-4 rule to namespaces owned by the directory mapping", async () => {
  expect(await check("LegacyTypes.php", "namespace Legacy;\nclass LegacyHelper {}", ["src/LegacyTypes.php"])).toHaveLength(0);
  expect(await check("LegacyTypes.php", "namespace App;\nclass LegacyHelper {}")).toHaveLength(1);
});

it("allows a test file with top-level calls and a helper class", async () => {
  expect(await check("RenderTest.php", "namespace App;\nit('can render', function () {});\nclass RenderHelper {}")).toHaveLength(0);
});
