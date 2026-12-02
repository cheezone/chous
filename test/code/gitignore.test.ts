import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkspaceSnapshot } from "../../src/vfs/snapshot";
import ignore from "ignore";
import { gitignoreMatcher } from "../../src/vfs/gitignore";

/** A small deterministic generator, so a failure can be replayed. */
function random(seed: number) {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

describe("gitignore matcher", () => {
  it("answers exactly as the ignore library does", () => {
    const next = random(7);
    const pick = <T>(xs: T[]) => xs[Math.floor(next() * xs.length)]!;
    const words = ["src", "dist", "Build", "foo", "foo-bar", "a1", "log", "tmp", "node_modules", "café"];
    const part = () => pick([pick(words), `*${pick(words)}`, `${pick(words)}*`, "*", "**", "?oo", `[ab]${pick(words)}`, `\\#${pick(words)}`]);
    const pattern = () => {
      const segs = Array.from({ length: 1 + Math.floor(next() * 3) }, part).join("/");
      return `${pick(["", "", "!", "/"])}${segs}${pick(["", "", "/", ".log", ".tmp"])}`;
    };
    const path = () => Array.from({ length: 1 + Math.floor(next() * 4) }, () => `${pick(words)}${pick(["", "", ".log", ".tmp", "1", "x"])}`).join("/");
    let matched = 0;
    for (let round = 0; round < 40; round++) {
      const patterns = Array.from({ length: 1 + Math.floor(next() * 30) }, pattern);
      const reference = ignore().add(patterns);
      const indexed = gitignoreMatcher(patterns);
      for (let i = 0; i < 200; i++) {
        const rel = path();
        expect(indexed.ignores(rel), `${rel} against ${JSON.stringify(patterns)}`).toBe(reference.ignores(rel));
        if (reference.ignores(rel)) matched++;
      }
    }
    // Enough paths are ignored for the comparison to mean something.
    expect(matched).toBeGreaterThan(1000);
  });

  it("preserves rule order and parent matches when a required substring borders pattern syntax", () => {
    for (const [pattern, names] of [
      ["*.sln*", ["a.SLN", ".slnx", "sln", "plain"]],
      ["build-?[ab].log", ["build-1b.log", "build-1c.log", "build-aa.log"]],
      [String.raw`foo\[1\]*`, ["foo[1]", "FOO[1]extra", "foo1"]],
      ["src[[:digit:]]-*", ["src1-data", "src9-", "srcx-data"]],
      ["file.*-cache", ["file.a-cache", "file.-cache", "file.a-cached"]],
    ] as const) {
      for (const root of ["", "dir/", "group/dir/"]) {
        const rule = root + pattern;
        const paths = names.flatMap((name) => [root + name, root + name + "/child"]);
        for (const rules of [[rule], [rule, "!" + root + names[0]], ["!" + root + names[0], rule], ["group/", "!" + rule]]) {
          const indexed = gitignoreMatcher(rules);
          const reference = ignore().add(rules);
          for (const path of paths.concat(paths.toReversed())) {
            expect(indexed.ignores(path), JSON.stringify({ rules, path })).toBe(reference.ignores(path));
          }
        }
      }
    }
  });

  it("skips excluded directory reads and follows exceptions in nested ignore files", async () => {
    const root = fs.mkdtempSync(join(tmpdir(), "chous-prune-"));
    const reads = vi.spyOn(fs, "readdirSync");
    syncBuiltinESMExports();
    try {
      fs.writeFileSync(join(root, ".gitignore"), "dist/\noutput/\n");
      for (const path of ["dist", "src/dist", "src/output", "src/keep"]) {
        fs.mkdirSync(join(root, path), { recursive: true });
        fs.writeFileSync(join(root, path, "data.txt"), "data");
      }
      fs.writeFileSync(join(root, "src/.gitignore"), "!output/\ndist/\n");
      const snapshot = await buildWorkspaceSnapshot({ root });
      const visited = reads.mock.calls.map(([dir]) => dir);
      expect(visited).toContain(join(root, "src/output"));
      expect(visited).not.toContain(join(root, "dist"));
      expect(visited).not.toContain(join(root, "src/dist"));
      expect(snapshot.exists("src/output/data.txt")).toBe(true);
      expect(snapshot.exists("src/keep/data.txt")).toBe(true);
      expect(snapshot.exists("src/dist/data.txt")).toBe(false);
    } finally {
      reads.mockRestore();
      syncBuiltinESMExports();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays fast with a .gitignore of 20 000 lines", () => {
    const matcher = gitignoreMatcher(Array.from({ length: 20_000 }, (_, i) => `ignored-${i}/**/*.tmp`));
    const start = performance.now();
    for (let i = 0; i < 20_000; i++) matcher.ignores(`src/m${i % 200}/f${i}.ts`);
    expect(matcher.ignores("ignored-7/x/y.tmp")).toBe(true);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
