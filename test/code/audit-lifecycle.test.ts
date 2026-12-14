import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { lintWorkspace } from "../../src/rules/lint";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function lifecycle(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "chous-lifecycle-"));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return (await lintWorkspace({ root, today: "2026-11-25" })).issues
    .filter((i) => i.message.key.startsWith("issue.lifecycle."))
    .map((i) => i.message.params?.name ?? i.message.key);
}

it("reads the version after an nvmrc comment and ignores an inline comment", async () => {
  expect(await lifecycle({ ".nvmrc": "# Runtime version\n\nlts/gallium # supported by the build\n" })).toEqual(["Node 16"]);
});

it("respects npm engine range comparator syntax and patch bounds", async () => {
  const check = (node: string) => lifecycle({ "package.json": JSON.stringify({ engines: { node } }) });
  expect(await check(">=20 <22.0.1")).toEqual([]);
  expect(await check(">=20 <22.0.0")).toEqual(["issue.lifecycle.declared"]);
  expect(await check(">= 20 < 22")).toEqual(["issue.lifecycle.declared"]);
  expect(await check("^20 <22")).toEqual(["issue.lifecycle.declared"]);
});

it("uses matching locked releases for framework tags and aliases", async () => {
  const check = (name: string, spec: string, version: string, lockSpec = spec) => lifecycle({
    "package.json": JSON.stringify({ dependencies: { [name]: spec } }),
    "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {
      "": { dependencies: { [name]: lockSpec } }, [`node_modules/${name}`]: { version, name: "@angular/core" },
    } }),
  });
  expect(await check("@angular/core", "latest", "12.2.0")).toEqual(["Angular 12"]);
  expect(await check("@angular/core", "latest", "12.2.0", "next")).toEqual([]);
  expect(await check("@angular/core", "12-legacy", "20.0.0")).toEqual(["Angular 20"]);
  expect(await check("@angular/core", "12-legacy", "22.0.0")).toEqual([]);
  expect(await check("angular-core", "npm:@angular/core@^12", "12.2.0")).toEqual(["Angular 12"]);
});

it("reads workflow input mappings regardless of YAML formatting and ignores script text", async () => {
  const file = ".github/workflows/ci.yml";
  const head = "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n";
  expect(await lifecycle({ [file]: head + "      - with: {node-version: 16}\n        uses: actions/setup-node@v4\n" })).toEqual(["Node 16"]);
  expect(await lifecycle({ [file]: head + "      - run: |\n          cat <<'EOF'\n          image: node:16\n          EOF\n" })).toEqual([]);
});

it("keeps workflow findings when an unrelated job reuses a YAML anchor", async () => {
  expect(await lifecycle({ ".github/workflows/ci.yml": `name: Check
on: push
jobs:
  runtime:
    runs-on: &runner ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: &node-version '16'
  greeting:
    runs-on: *runner
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: *node-version
` })).toEqual(["Node 16"]);
});

it("reads Docker FROM continuations and skips heredocs", async () => {
  expect(await lifecycle({ Dockerfile: "FROM --platform=linux/amd64 \\\n    node:16\n" })).toEqual(["Node 16"]);
  expect(await lifecycle({ Dockerfile: "FROM\\\n    node:16\n" })).toEqual(["Node 16"]);
  expect(await lifecycle({ Dockerfile: "FROM node:24\nRUN <<'EOF'\ncat <<'TEXT'\nFROM node:16\nTEXT\nEOF\n" })).toEqual([]);
  expect(await lifecycle({ Dockerfile: "FROM node:24 AS build\nRUN echo 'write <<EOF'\nFROM node:16\n" })).toEqual(["Node 16"]);
});

it("uses actual Django dependency declarations", async () => {
  expect(await lifecycle({ "requirements.txt": "# django==3.2.25\nDjango==5.2.0\n" })).toEqual([]);
  expect(await lifecycle({ "requirements.txt": "# Django pin\nDjango==3.2.25\n" })).toEqual(["Django 3.2"]);
  expect(await lifecycle({ "pyproject.toml": '# django==3.2.25\n[project]\ndependencies=["Django==5.2.0"]\n' })).toEqual([]);
});

it("reads a Django pin with extras and pip hash options", async () => {
  const hash = "a".repeat(64);
  expect(await lifecycle({ "requirements.txt": `Django[argon2]==3.2.25 \\\n    --hash=sha256:${hash}\n` })).toEqual(["Django 3.2"]);
});

it("reads the Node version file declared by a workflow", async () => {
  expect(await lifecycle({
    ".ci/version.txt": "16\n",
    ".github/workflows/ci.yml": `jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with: {node-version-file: .ci/version.txt}
`,
  })).toEqual(["Node 16"]);
});

it("reads Ruby, PHP, Go and .NET runtime declarations without confusing compatibility declarations", async () => {
  expect(await lifecycle({
    ".ruby-version": "ruby-3.1.4\n",
    ".go-version": "go1.22.4\n",
    "global.json": JSON.stringify({ sdk: { version: "8.0.202" } }),
    "go.mod": "module example.com/m\n\ngo 1.18\n",
    "composer.json": JSON.stringify({ require: { php: ">=7.4" } }),
    "Dockerfile": [
      "FROM php:8.1-cli AS php",
      "FROM mcr.microsoft.com/dotnet/aspnet:8.0-bookworm-slim",
    ].join("\n"),
    ".github/workflows/ci.yml": `jobs:
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-go@v5
        with: {go-version-file: go.mod}
      - uses: shivammathur/setup-php@v2
        with: {php-version: '8.0'}
      - uses: ruby/setup-ruby@v1
        with: {ruby-version: '3.0'}
      - uses: actions/setup-dotnet@v4
        with: {dotnet-version: '6.0.x'}
`,
  })).toEqual([
    "Ruby 3.1",
    "Go 1.22",
    ".NET 8.0",
    "PHP 8.1",
    ".NET 8.0",
    "PHP 8.0",
    "Ruby 3.0",
    ".NET 6.0",
  ]);
});

it("requires a full SDK version in global.json, even when setup-dotnet accepts a wildcard", async () => {
  for (const version of ["8.0", "8.0.x", "^8.0.100"]) {
    expect(await lifecycle({ "global.json": JSON.stringify({ sdk: { version } }) })).toEqual([]);
  }
});

it("respects global.json rollForward across major or legacy minor versions", async () => {
  expect(await lifecycle({ "global.json": JSON.stringify({ sdk: { version: "8.0.202", rollForward: "major" } }) })).toEqual([]);
  expect(await lifecycle({ "global.json": JSON.stringify({ sdk: { version: "8.0.202", rollForward: "latestMajor" } }) })).toEqual([]);
  expect(await lifecycle({ "global.json": JSON.stringify({ sdk: { version: "3.0.100", rollForward: "minor" } }) })).toEqual([".NET 3.1"]);
});
