import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FACTS } from "../../src/facts";
import { nearest } from "../../src/facts/kit";
import { mirrorSets } from "../../src/rules/validators/measures";
import { gitignoreMatcher } from "../../src/vfs/gitignore";
import { personalExcludes, trackedPaths } from "../../src/vfs/git-index";
import { buildWorkspaceSnapshot, createMemorySnapshot, projectSnapshots, readPackageManifestSnapshot } from "../../src/vfs/snapshot";
import { checkWorkspaces, formatAgentSummary } from "../../src/agents/core";
import { createColorizer } from "../../src/color";
import { hashFile, readBytes, READ_LIMIT } from "../../src/fsutil";
import { getT } from "../../src/i18n";
import { lintWorkspace } from "../../src/rules/lint";
import { reportToJSON, renderReport } from "../../src/rules/report";
import { enginesMajors } from "../../src/rules/validators/lifecycle";
import { lintRepos, reposBelow, scanDirectory } from "../../src/scan";
import { resolveTaste } from "../../src/taste";
import { EOL, eolDate, hasEnded, type Product } from "../../src/taste/eol";

const dirs: string[] = [];
function repo() {
  const root = mkdtempSync(join(tmpdir(), "chous-property-"));
  dirs.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  return { root, git };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("decodes the same tracked names as Git across index encodings and UTF-8 prefix boundaries", () => {
  const { root, git } = repo();
  for (const prefix of ["ascii", "汉", "文件", "😀"]) {
    mkdirSync(join(root, prefix));
    for (const suffix of ["a", "汉", "江", "🙂", "🙃"]) writeFileSync(join(root, prefix, suffix), "");
  }
  git("add", "-A");
  for (const version of [2, 3, 4]) {
    if (version === 3) git("update-index", "--skip-worktree", "ascii/a");
    git("update-index", "--index-version", String(version));
    expect(readFileSync(join(root, ".git/index")).readUInt32BE(4)).toBe(version);
    expect([...(trackedPaths(root) ?? [])].sort()).toEqual(git("ls-files", "-z").split("\0").filter(Boolean).sort());
  }
});

it("matches Git for every combination of index membership and layered ignore exceptions", async () => {
  const { root, git } = repo();
  const files: string[] = [];
  for (const a of ["keep", "hide"]) for (const b of ["keep", "hide", "inherit"]) for (const c of ["keep", "hide", "inherit"]) {
    const dir = [a, b, c].join("-");
    mkdirSync(join(root, dir));
    if (c !== "inherit") writeFileSync(join(root, dir, ".gitignore"), (c === "keep" ? "!" : "") + "*.ts\n");
    for (const name of ["tracked.ts", "untracked.ts"]) {
      const path = dir + "/" + name;
      files.push(path);
      writeFileSync(join(root, path), "code");
      if (name === "tracked.ts") git("add", "-f", path);
    }
  }
  writeFileSync(join(root, ".git/info/exclude"), "hide-*/**/*.ts\n");
  writeFileSync(join(root, ".gitignore"), "*-hide-*/*.ts\n!*-keep-*/*.ts\n");
  const visible = new Set(git("ls-files", "-co", "--exclude-standard", "-z").split("\0"));
  const snap = await buildWorkspaceSnapshot({ root });
  for (const file of files) expect(snap.exists(file), file).toBe(visible.has(file));
});

it("agrees with Git when a literal borders a wildcard, a character class or an escaped bracket", () => {
  const { root, git } = repo();
  git("config", "core.ignoreCase", "true");
  git("config", "core.excludesFile", join(root, "no-global-excludes"));
  const names = ["proj.slnx", "PROJ.SLN", "keep.sln", "pkg[1]-source", "pkg1-source", "job-1a.tmp", "job-2c.tmp", "plain"];
  const paths = ["", "nested/", "deep/nested/"].flatMap((dir) =>
    names.flatMap((name) => [dir + name, dir + name + "/child"]));
  const positive = ["*.sln*", String.raw`pkg\[1\]*`, "job-?[ab].tmp"];
  for (const rules of [positive, [...positive, "!keep.sln"], ["!keep.sln", ...positive], ["nested/", ...positive, "!nested/keep.sln"]]) {
    writeFileSync(join(root, ".gitignore"), rules.join("\n") + "\n");
    const expected = new Set(git("check-ignore", "--no-index", "--", ...paths).split("\n").filter(Boolean));
    const indexed = gitignoreMatcher(rules);
    expect(paths.filter((p) => indexed.ignores(p))).toEqual(paths.filter((p) => expected.has(p)));
    expect(expected.size).toBeGreaterThan(0);
    expect(expected.size).toBeLessThan(paths.length);
  }
});

it("keeps exactly the indexed files beneath ignored trees with shared parent paths", async () => {
  const { root, git } = repo();
  writeFileSync(join(root, ".gitignore"), "out*/\n");
  const paths = [];
  for (const parent of ["out", "out-old", "out/a", "out/a/b", "out/ab", "out/a/b/c"]) {
    mkdirSync(join(root, parent), { recursive: true });
    for (const name of ["first", "second", "extra"]) {
      const rel = parent + "/" + name;
      paths.push(rel);
      writeFileSync(join(root, rel), "some content");
    }
  }
  for (const version of [2, 4]) {
    git("add", "-f", ...paths.filter((p) => !p.endsWith("/extra")));
    git("update-index", "--index-version", String(version));
    const tracked = new Set(git("ls-files", "-z").split("\0").filter(Boolean));
    const snapshot = await buildWorkspaceSnapshot({ root });
    for (const p of paths) expect(snapshot.exists(p), p).toBe(tracked.has(p));
    expect(new Set(snapshot.ignoredTracked?.flatMap((group) => group.files))).toEqual(tracked);
  }
});

it("counts shared and changed paths independently of file order at both mirror thresholds", () => {
  for (const same of [8, 9, 10, 11, 12]) for (const changed of [0, 1, same, same + 1]) {
    const files: [string, string][] = [];
    const differences: string[] = [];
    for (let i = 0; i < same + changed; i++) {
      const name = "field-" + i;
      files.push(["web/" + name, "A"], ["admin/" + name, i < same ? "A" : "B"]);
      if (i >= same) differences.push(name);
    }
    const expected = same >= 10 && same >= changed
      ? [{ dirs: ["admin", "web"], same, differ: changed, changed: differences.sort() }]
      : [];
    for (const order of [files, [...files].reverse()]) {
      const contents = new Map(order);
      const sizes = new Map(order.map(([path, content]) => [path, content.length]));
      expect(mirrorSets(sizes, (p) => contents.get(p)).sets).toEqual(expected);
    }
  }
});

it("intersects major bounds regardless of comparator order", () => {
  for (let low = 10; low <= 24; low++) for (const span of [1, 2, 5]) {
    const high = low + span;
    const expected = Array.from({ length: span }, (_, n) => low + n);
    expect(enginesMajors(`>=${low} <${high + 3} <${high}`)).toEqual(expected);
    expect(enginesMajors(`<${high} >=${low} <${high + 3}`)).toEqual(expected);
    expect(enginesMajors(`>=${low}`)).toBeUndefined();
  }
});

it("preserves the recorded end date across patch versions for every scheduled product", () => {
  for (const product of Object.keys(EOL) as Product[]) {
    for (const { version, date } of EOL[product].versions) {
      for (const patch of [0, 1, 99]) expect(eolDate(product, version + "." + patch)).toBe(date);
      if (date) {
        const yesterday = new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
        expect(hasEnded(date, yesterday)).toBe(false);
      }
      expect(hasEnded(date, date)).toBe(true);
    }
  }
});

it("keeps every detailed path across line endings, translations, and human and agent display limits", async () => {
  for (const count of [1, 5, 6, 50, 51]) {
    const { root } = repo();
    const names = Array.from({ length: count }, (_, i) => `field (${String(i).padStart(2, "0")}).ts`);
    for (const eol of ["\n", "\r\n"]) {
      for (const name of names) writeFileSync(join(root, name), ("x" + eol).repeat(1001));
      const result = await lintWorkspace({ root });
      for (const lang of ["en", "zh"]) {
        const t = getT(lang).t;
        const report = reportToJSON(result, t);
        const finding = report.findings.find((f) => f.key === "issue.measure.longFiles");
        expect(finding?.details?.files).toEqual(names.map((path) => ({ path, bytes: 2002, lines: 1001 })));
        expect(report.counts.smells + report.counts.reviews).toBe(result.issues.length);
        const text = renderReport(result, { t, verbose: false, color: createColorizer({ enabled: false }) });
        expect(names.filter((n) => text.includes(n))).toEqual(names.slice(0, 5));
        if (count > 5) {
          const color = createColorizer({ enabled: true });
          const colored = renderReport(result, { t, verbose: false, color });
          expect(colored).toContain(color.bold("chous --json"));
        }
        const { summary } = await checkWorkspaces({ workspaceRoots: [root], lang });
        expect(names.filter((n) => summary.includes(n))).toEqual(names.slice(0, 50));
      }
    }
  }
});

it("keeps one summary line per item for every ASCII control and C1 control", () => {
  for (const code of [...Array.from({ length: 32 }, (_, n) => n), ...Array.from({ length: 33 }, (_, n) => n + 127)]) {
    const item = "part" + String.fromCharCode(code) + "end";
    const summary = formatAgentSummary("en", [{ root: ".", displayPath: item, message: "test", verdict: "review", items: [item] }]);
    const escaped = "part\\x" + code.toString(16).padStart(2, "0") + "end";
    expect(summary.split(escaped)).toHaveLength(3);
  }
});

it("projects exactly the root entries strictly below each requested directory, preserving order and identity by absolute path", () => {
  const tree = Object.fromEntries(["a", "aa", "a[1]", "包"].map((d) => [d, { src: { "file.ts": "x" }, child: { src: { "z.ts": "y" } } }]));
  const root = createMemorySnapshot(join(tmpdir(), "chous-view"), tree);
  const projects = Object.keys(tree).flatMap((dir) => [dir, dir + "/child"]);
  for (const order of [projects, [...projects].reverse(), [], ["missing"]]) {
    const views = [...projectSnapshots(root, order)];
    expect(views.map(([dir]) => dir)).toEqual(order);
    for (const [dir, view] of views) {
      const entries = [...root.byRel.values()].filter((e) => e.relPath.startsWith(dir + "/"));
      expect([...view.byRel.keys()]).toEqual(entries.map((e) => e.relPath.slice(dir.length + 1)));
      expect([...view.byAbs.keys()]).toEqual(entries.map((e) => e.absPath));
      expect(view.visibleAbs).toEqual(new Set(view.byAbs.keys()));
      expect(view.fileCount).toBe(entries.filter((e) => !e.isDir).length);
    }
  }
});

it("prefixes each independent repository's findings once while keeping the outer project's own files", async () => {
  const outer = mkdtempSync(join(tmpdir(), "chous-folder-"));
  dirs.push(outer);
  const paths = ["pkg", "pkg-old", "a/b[1]", "包/app"];
  writeFileSync(join(outer, ".chous"), "{}");
  writeFileSync(join(outer, "package.json"), JSON.stringify({ name: "outer", private: true, workspaces: ["*"] }));
  for (const name of paths) {
    const dir = join(outer, name);
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, ".nvmrc"), "16");
    writeFileSync(join(dir, "long.ts"), "x\n".repeat(1001));
  }
  const repos = reposBelow(outer)!;
  expect(new Set(repos)).toEqual(new Set(paths.map((p) => join(outer, p))));
  for (const maxDepth of [0, 1, 2]) for (const lang of ["en", "zh"]) {
    const expected = paths.filter((p) => p.split("/").length <= maxDepth).map(normalize);
    const scan = await scanDirectory({ dir: outer, maxDepth, lang });
    expect(scan.repos.map((r) => r.root).sort()).toEqual(expected.length ? expected.sort() : ["."]);
    for (const r of scan.repos.filter((r) => r.root !== ".")) {
      const single = await scanDirectory({ dir: join(outer, r.root), lang });
      expect(r.issues).toEqual(single.repos[0]!.issues);
    }
  }
  for (const order of [repos, [...repos].reverse()]) {
    const result = await lintRepos(outer, order);
    expect(result.issues.filter((i) => i.displayPath === ".chous")).toHaveLength(1);
    expect(result.issues.filter((i) => i.ruleKind === "lifecycle").map((i) => i.displayPath).sort())
      .toEqual(paths.map((p) => p + "/.nvmrc (Node 16)").sort());
    const report = reportToJSON(result, getT("en").t);
    const files = report.findings.filter((f) => f.key === "issue.measure.longFiles")
      .flatMap((f) => (f.details!.files as { path: string }[]).map((item) => item.path));
    expect(files.sort()).toEqual(paths.map((p) => p + "/long.ts").sort());
  }
});

it("groups naming styles across JS-family extensions into one headline, retaining every affected directory", async () => {
  const { root } = repo();
  const expected = [];
  for (const ext of ["ts", "js", "vue"]) for (const other of ["ts", "js", "vue"]) {
    const dir = ext + "-" + other;
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "datePicker." + ext), "");
    writeFileSync(join(root, dir, "date-picker." + other), "");
    expected.push(dir + "/");
  }
  const result = await lintWorkspace({ root });
  const issues = result.issues.filter((i) => i.message.key === "issue.twins.styles");
  expect(issues.map((i) => i.displayPath).sort()).toEqual(expected.sort());
  const t = getT("en").t;
  const text = renderReport({ ...result, issues }, { t, verbose: true, color: createColorizer({ enabled: false }) });
  expect(text.match(/mixed naming styles/g)).toHaveLength(1);
  for (const dir of expected) expect(text).toContain("[" + dir + "]");
});

it("preserves an author's full deprecation across message lengths and dependency sections", async () => {
  for (const length of [1, 299, 300, 301, 501]) {
    const { root } = repo();
    const words = "x".repeat(length);
    const deps = { old: "1.0.0" };
    const field = length % 2 ? "dependencies" : "devDependencies";
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test", [field]: deps }));
    writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {
      "": { [field]: deps }, "node_modules/old": { version: "1.0.0", deprecated: words },
    } }));
    const result = await lintWorkspace({ root });
    const hits = result.issues.filter((i) => i.ruleKind === "deprecated");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.message.params?.message).toBe(words.slice(0, 300));
    expect(hits[0]?.details?.message).toBe(words);
  }
});

it("counts a workspace dependency once per package when the same spec occurs in several sections", async () => {
  for (const count of [1, 2, 4]) {
    const { root } = repo();
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "r", private: true, dependencies: { vite: "1.0.0" } }));
    for (let i = 0; i < count; i++) {
      const dir = join(root, "apps", "p" + i);
      mkdirSync(dir, { recursive: true });
      const deps = { vite: "^2.0.0" };
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p" + i, dependencies: deps, devDependencies: deps }));
    }
    const result = await lintWorkspace({ root });
    const drift = result.issues.filter((i) => i.message.key === "issue.workspace.drift");
    expect(drift).toHaveLength(1);
    const versions = drift[0]?.details?.versions as { path: string }[];
    expect(versions.map((v) => v.path)).toEqual(["package.json", ...Array.from({ length: count }, (_, i) => `apps/p${i}/package.json`)]);
  }
});

it("a fresh scan reads current lockfile content even at the same size and modification time", async () => {
  const { root } = repo();
  const deps = { widget: "1.0.0" };
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test", dependencies: deps }));
  const path = join(root, "package-lock.json");
  for (const word of ["alpha", "bravo", "alpha"]) {
    writeFileSync(path, JSON.stringify({ packages: {
      "": { dependencies: deps }, "node_modules/widget": { version: "1.0.0", deprecated: word },
    } }));
    utimesSync(path, 1700000000, 1700000000);
    const { issues } = await lintWorkspace({ root });
    expect(issues.find((i) => i.ruleKind === "deprecated")?.details?.message).toBe(word);
  }
});

it("keeps pairs separate across a bridge unless the whole mirror set shares enough identical paths", () => {
  for (const n of [10, 11, 20]) for (const shared of [0, 1, n]) {
    const files = new Map<string, string>();
    for (let i = 0; i < n; i++) {
      for (const dir of ["a", "b"]) files.set(dir + "/left-" + i, "L");
      for (const dir of ["b", "c"]) files.set(dir + "/right-" + i, "R");
    }
    for (let i = 0; i < shared; i++) for (const d of ["a", "b", "c"]) files.set(d + "/common-" + i, "C");
    const sizes = new Map([...files].map(([p, data]) => [p, data.length]));
    const { sets, covered } = mirrorSets(sizes, (p) => files.get(p));
    expect(sets.length).toBeGreaterThan(0);
    for (const set of sets) {
      const names = new Set([...files.keys()].map((p) => p.split("/")[1]!));
      const identical = [...names].filter((name) => set.dirs.every((d) => files.has(d + "/" + name)));
      expect(set.same).toBe(identical.length);
      for (const name of identical) {
        const paths = set.dirs.map((d) => d + "/" + name);
        expect(covered.get(paths[0]!)?.some((id) => paths.every((p) => covered.get(p)?.includes(id)))).toBe(true);
      }
    }
    expect(sets.some((s) => s.dirs.length === 3)).toBe(false);
  }
});

it("assigns each dependency name and alias target to its first declaring section", () => {
  const { root } = repo();
  const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  for (let mask = 1; mask < 1 << fields.length; mask++) {
    const active = fields.filter((_, i) => mask & (1 << i));
    const pkg = Object.fromEntries(active.toReversed().map((section) => [section, {
      alias: "npm:@scope/tool@1", "@scope/tool": "2", [section]: "npm:alias@3",
    }]));
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
    const manifest = readPackageManifestSnapshot(root);
    expect([...manifest.deps]).toEqual(["alias", "@scope/tool", ...active]);
    expect(manifest.depSections.get("alias")).toBe(active[0]);
    expect(manifest.depSections.get("@scope/tool")).toBe(active[0]);
    for (const section of active) expect(manifest.depSections.get(section)).toBe(section);
  }
});

it("excludes vendored and fixture packages from major-version drift across workspace layouts", async () => {
  for (const other of ["vendor/pkg", "testdata/pkg", "tests/fixtures/pkg", "vendor-tools/pkg", "apps/pkg"]) {
    const { root } = repo();
    mkdirSync(join(root, other), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({
      name: "root", private: true, workspaces: [other], dependencies: { shared: "^1.0.0" },
    }));
    writeFileSync(join(root, other, "package.json"), JSON.stringify({ name: "pkg", dependencies: { shared: "^2.0.0" } }));
    writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:\n  - '${other}'\n`);
    const own = other.startsWith("vendor-tools/") || other.startsWith("apps/");
    for (const markVendored of [false, true]) {
      if (markVendored) writeFileSync(join(root, ".gitattributes"), other + "/** linguist-vendored\n");
      const result = await lintWorkspace({ root });
      expect(result.workspacePackages).toContain(other);
      const drift = result.issues.filter((issue) => issue.message.key === "issue.workspace.drift");
      expect(drift, other).toHaveLength(own && !markVendored ? 1 : 0);
    }
  }
});

it("keeps npm alias targets and their nested source references in every dependency section", async () => {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const { root } = repo();
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "test", [field]: { calendar: "npm:moment@2" } }));
    const result = await lintWorkspace({ root });
    for (const lang of ["en", "zh"]) {
      const report = reportToJSON(result, getT(lang).t);
      const hit = report.findings.find((f) => f.params.name === "moment");
      expect(hit?.sources.some((s) => s.includes("momentjs.com"))).toBe(true);
    }
  }
});

it("uses the English singular exactly at one for copy sets and crowded directories", () => {
  const t = getT("en").t;
  for (const count of [0, 1, 2, 3, 9, 10, 11, 20, 21, 100]) {
    expect(t("issue.measure.copies", { count })).toMatch(new RegExp("^" + count + (count === 1 ? " set of " : " sets of ")));
    expect(t("issue.measure.flatDirs", { count, limit: 50 })).toMatch(new RegExp("^" + count + (count === 1 ? " directory holds " : " directories hold ")));
  }
});

it("agrees with Git on root-anchored exclusions at every tested depth and extension", async () => {
  const { root, git } = repo();
  writeFileSync(join(root, ".gitignore"), "/*.txt\n!keep.txt\n/*.ts\n");
  const paths = [];
  for (const dir of ["", "src", "src/nested", "d[1]"]) {
    mkdirSync(join(root, dir), { recursive: true });
    for (const name of ["a.ts", "a.txt", "keep.txt", "a.md"]) {
      const path = dir ? dir + "/" + name : name;
      writeFileSync(join(root, path), name);
      paths.push(path);
    }
  }
  const expected = new Set(git("ls-files", "-o", "--exclude-standard", "-z").split("\0"));
  const snapshot = await buildWorkspaceSnapshot({ root });
  for (const path of paths) expect(snapshot.exists(path), path).toBe(expected.has(path));
});

it("hashes all bytes and reads precisely the requested head or tail around chunk boundaries", () => {
  const { root } = repo();
  const path = join(root, "data");
  for (const size of [0, 1, 511, 4096, 2 ** 20 - 1, 2 ** 20, 2 ** 20 + 1]) {
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; i++) bytes[i] = i % 251;
    writeFileSync(path, bytes);
    expect(hashFile(path)).toBe(createHash("sha256").update(bytes).digest("hex"));
    for (const n of [0, 1, 31, 512]) {
      expect(readBytes(path, n)).toEqual(bytes.subarray(0, n));
      expect(readBytes(path, n, true)).toEqual(bytes.subarray(Math.max(0, size - n)));
    }
  }
});

it("agrees with Git when nested attribute and ignore files live under literal pattern characters", async () => {
  const { root, git } = repo();
  const pairs: [string, string][] = [["d[1]", "d1"], ["!d", "d"], ["#src", "src"], ["(one)", "one"]];
  if (process.platform !== "win32") pairs.push(["a*b", "aZZb"], ["a?b", "axb"], ["a\\b", "ab"]);
  const paths: string[] = [];
  for (const [literal, sibling] of pairs) {
    for (const dir of [literal, sibling]) {
      mkdirSync(join(root, dir, "sub"), { recursive: true });
      for (const rel of ["main.ts", "sub/main.ts", "sub/keep.ts", "extra.md"]) {
        const path = dir + "/" + rel;
        writeFileSync(join(root, path), "");
        paths.push(path);
      }
    }
    writeFileSync(join(root, literal, ".gitignore"), "*.ts\n!sub/keep.ts\n");
    writeFileSync(join(root, literal, ".gitattributes"), "*.ts linguist-vendored\nsub/keep.ts -linguist-vendored\n");
  }
  const visible = new Set(git("ls-files", "-o", "--exclude-standard", "-z").split("\0"));
  const attrs = git("check-attr", "-z", "linguist-vendored", "--", ...paths).split("\0");
  const snapshot = await buildWorkspaceSnapshot({ root });
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    expect(snapshot.exists(path), path).toBe(visible.has(path));
    expect(snapshot.notOurs.test(path), path).toBe(attrs[i * 3 + 2] === "set");
  }
});

it("keeps markers in hard-excluded directories discoverable at each eligible parent", async () => {
  const { root, git } = repo();
  for (const parent of ["plain", "nested/project", "中文", "d[1]"]) {
    mkdirSync(join(root, parent, "build", "tmp"), { recursive: true });
    writeFileSync(join(root, parent, "build.gradle"), "");
    writeFileSync(join(root, parent, "build", ".gitignore"), "*.tmp\n");
    writeFileSync(join(root, parent, "build", "tracked.tmp"), "data");
    git("add", "-f", parent + "/build/tracked.tmp");
  }
  const result = await lintWorkspace({ root });
  for (const parent of ["plain", "nested/project", "中文", "d[1]"]) {
    expect(result.issues.filter((i) => i.message.key === "issue.leak.artifact" && i.displayPath === parent + "/build/")).toHaveLength(1);
    expect(result.issues.some((i) => i.message.key === "issue.leftover.ignoredTracked" && i.displayPath === parent + "/build/tracked.tmp")).toBe(true);
  }
});

it("uses literal cwd boundaries and keeps scoped glob queries independent of cache order", () => {
  const { root } = repo();
  const snap = createMemorySnapshot(root, { app: { "a.md": "", "a.ts": "" }, apr: { "a.ts": "" } });
  const multiline = createMemorySnapshot(root, { "line\nbreak": { "a.ts": "" } });
  expect(multiline.match("**/*.ts")).toEqual([join(root, "line\nbreak", "a.ts")]);
  // A NUL in one exact pattern must never alias a pair of valid patterns.
  for (const dir of ["app", "apr"]) {
    const names = ["a.ts", "a.md"];
    expect(snap.match(names.join("\0"), { cwd: dir })).toEqual([]);
    expect(snap.match(names, { cwd: dir })).toEqual(names.filter((n) => snap.exists(join(dir, n))).map((n) => join(root, dir, n)));
    expect(snap.match("@(app|apr)/*.ts")).toEqual(["app", "apr"].map((d) => join(root, d, "a.ts")));
  }
});

it("attributes a literal runtime pin to its workflow step and Docker stage across equivalent spellings", async () => {
  const { root } = repo();
  const workflow = join(root, ".github", "workflows");
  mkdirSync(workflow, { recursive: true });
  for (const version of ["14", "16", "18"]) for (const newline of ["\n", "\r\n"]) {
    const pin = version + ".0.0";
    writeFileSync(join(workflow, "ci.yml"), [
      "jobs:", "  test:", "    steps:", "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: '" + pin + "'", "      - uses: example/another@v1",
      "        with:", "          node-version: '10'", "      - uses: actions/setup-node@v4",
      "        with:", "          node-version: ${{ matrix.node }}",
    ].join(newline));
    writeFileSync(join(root, "Dockerfile"), [
      "ARG RUNTIME=" + pin, "FROM --platform=linux/amd64 registry.example:5000/library/node:${RUNTIME}-alpine AS build",
      "FROM scratch",
    ].join(newline));
    const { issues } = await lintWorkspace({ root, today: "2026-11-25" });
    expect(issues.filter((i) => i.ruleKind === "lifecycle").map((i) => i.displayPath).sort())
      .toEqual([".github/workflows/ci.yml", "Dockerfile"].map((file) => file + " (Node " + version + ")"));
  }
});

it("checks marked outputs in owned trees and skips them in nested fixture and vendor trees", async () => {
  const { root } = repo();
  const expected: string[] = [];
  for (const prefix of ["", "nested/"]) for (const parent of ["src", "vendor", "tests/fixtures", "testdata", "vendor-tools"]) {
    const dir = prefix + parent + "/app";
    mkdirSync(join(root, dir, "coverage"), { recursive: true });
    writeFileSync(join(root, dir, "coverage", "lcov.info"), "");
    if (parent === "src" || parent === "vendor-tools") expected.push(dir + "/coverage/");
  }
  const { issues } = await lintWorkspace({ root });
  expect(issues.filter((i) => i.message.key === "issue.leak.artifact").map((i) => i.displayPath).sort()).toEqual(expected.sort());
});

it("uses the nearest enclosing manifest at every depth, including the root and missing case", () => {
  const parts = ["one", "one-more", "one", "[pkg]", "包"];
  const parents = Array.from({ length: parts.length + 1 }, (_, n) => parts.slice(0, n).join("/"));
  const marker = "Cargo.toml";
  for (let mask = 0; mask < 2 ** parents.length; mask++) {
    const marked = parents.filter((_, index) => mask & (1 << index));
    const prefix = (dir: string) => dir ? dir + "/" : "";
    const all = new Set([...marked.map((dir) => prefix(dir) + marker), "one-more/Cargo.toml"]);
    for (const [i, dir] of parents.entries()) {
      const file = { all, dir, rel: prefix(dir) + "lib.rs", name: "lib.rs", text: () => "", read: () => "", ours: () => true };
      const nearestDir = parents.slice(0, i + 1).reverse().find((p) => marked.includes(p));
      expect(nearest(file, marker)).toBe(nearestDir === undefined ? undefined : prefix(nearestDir));
    }
  }
});

it("distinguishes copies that first differ at any sampled byte even when their size and timestamps match", async () => {
  const { root } = repo();
  const original = Buffer.alloc(8192, 65);
  for (const name of ["first.bin", "second.bin"]) writeFileSync(join(root, name), original);
  for (const at of [-1, 0, 511, 4095, 4096, 8191, -1]) {
    const bytes = Buffer.from(original);
    if (at >= 0) bytes[at] = 66;
    writeFileSync(join(root, "second.bin"), bytes);
    for (const file of ["first.bin", "second.bin"]) utimesSync(join(root, file), 1700000000, 1700000000);
    const { issues } = await lintWorkspace({ root });
    const copies = issues.find((i) => i.message.key === "issue.measure.copies");
    expect(copies?.details?.groups ?? []).toEqual(at < 0 ? [{ files: ["first.bin", "second.bin"], bytes: original.length }] : []);
  }
});

it("selects and skips literal directory names independently of similarly spelled siblings", async () => {
  const { root } = repo();
  for (const dir of ["pkg[1]", "pkg1", "(pkg)"]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "child.ts"), "");
  }
  for (const rel of ["pkg[1]", "./pkg[1]", "pkg[1]/"]) {
    const selected = await buildWorkspaceSnapshot({ root, relevantDirs: new Set([rel]) });
    const skipped = await buildWorkspaceSnapshot({ root, skipDirs: [rel] });
    for (const name of ["pkg[1]", "pkg1", "(pkg)"]) {
      expect(selected.exists(name + "/child.ts")).toBe(name === "pkg[1]");
      expect(skipped.exists(name + "/child.ts")).toBe(name !== "pkg[1]");
    }
  }
});

it("matches descendants of a literal globstar prefix without including the prefix directory itself", () => {
  const { root } = repo();
  const snap = createMemorySnapshot(root, { src: { sub: { "main.ts": "" }, empty: "dir" } });
  for (const cwd of [".", "src"]) for (const onlyFiles of [false, true]) {
    const path = cwd === "." ? "src/sub" : "sub";
    expect(snap.match(path + "/**", { cwd, onlyFiles })).toEqual([join(root, "src", "sub", "main.ts")]);
  }
});

it.runIf(process.platform !== "win32")("counts a tracked file once regardless of its number of internal symlink aliases", async () => {
  const { root, git } = repo();
  const content = "x".repeat(8192);
  writeFileSync(join(root, "original.bin"), content);
  writeFileSync(join(root, "real-copy.bin"), content);
  for (const index of [0, 1, 2, 3]) {
    const alias = "alias-" + index + ".bin";
    symlinkSync(index === 0 ? "original.bin" : "alias-" + (index - 1) + ".bin", join(root, alias));
    git("add", "--", alias);
    const snapshot = await buildWorkspaceSnapshot({ root });
    expect(snapshot.exists(alias)).toBe(true);
    const { issues } = await lintWorkspace({ root });
    const groups = issues.find((i) => i.message.key === "issue.measure.copies")?.details?.groups as { files: string[] }[];
    expect(groups).toHaveLength(1);
    expect(groups[0]!.files).toHaveLength(2);
    expect(groups[0]!.files).toContain("real-copy.bin");
  }
});

it("reads each Rust source at most once across overlapping crate scopes, in either lookup order", () => {
  const rule = FACTS.find((fact) => fact.id === "rustModuleName")!;
  for (const reverse of [false, true]) for (const primed of [false, true]) {
    const tree = new Map([
      ["app/Cargo.toml", ""], ["app/child/Cargo.toml", ""], ["app-other/Cargo.toml", ""],
      ["app/Outer.rs", ""], ["app/child/Inner.rs", ""], ["app/child/Wrong.rs", ""],
      ["app/child/src.rs", '#[path = "nested/Inner.rs"]\n#[path = "Outer.rs"]'],
      ["app-other/src.rs", '#[path = "Wrong.rs"]'],
    ]);
    const cached = new Map<string, string[]>();
    if (primed) cached.set("app/child/src.rs", ["Inner.rs", "Outer.rs"]);
    const reads: string[] = [];
    const all = new Set(tree.keys());
    const queries = ["app/Outer.rs", "app/child/Inner.rs", "app/child/Wrong.rs"];
    for (const rel of reverse ? queries.reverse() : queries) {
      const name = rel.split("/").at(-1)!;
      const result = rule.check({ rel, name, dir: rel.slice(0, -name.length - 1), all, ours: () => true,
        text: () => tree.get(rel)!, rustPathNames: cached, read(path) { reads.push(path); return tree.get(path)!; },
      });
      expect(result).toEqual(name === "Wrong.rs" ? { name: "Wrong" } : undefined);
    }
    expect(reads).toHaveLength(new Set(reads).size);
    expect(reads.includes("app/child/src.rs")).toBe(!primed);
    expect(reads).not.toContain("app-other/src.rs");
  }
});

it("compares all bytes of source copies on both sides of the measurement read limit", async () => {
  const { root } = repo();
  for (const size of [8192, READ_LIMIT - 1, READ_LIMIT, READ_LIMIT + 1]) {
    const bytes = Buffer.alloc(size, 65);
    bytes.write("// @generated\n");
    writeFileSync(join(root, "a.ts"), bytes);
    writeFileSync(join(root, "b.bin"), bytes);
    bytes[size - 1] = 66;
    writeFileSync(join(root, "c.ts"), bytes);
    const report = await lintWorkspace({ root });
    const copies = report.issues.find((i) => i.message.key === "issue.measure.copies");
    expect(copies?.details?.groups).toEqual([{ files: ["a.ts", "b.bin"], bytes: size }]);
  }
});

it("uses current Rust declarations for measured and unmeasured sources on each fresh scan", async () => {
  const { root } = repo();
  writeFileSync(join(root, "Cargo.toml"), "[package]");
  writeFileSync(join(root, "Alpha.rs"), "");
  writeFileSync(join(root, "Bravo.rs"), "");
  for (const padding of [0, 2000]) for (const [declared, other] of [["Alpha", "Bravo"], ["Bravo", "Alpha"]]) {
    const path = join(root, "lib.rs");
    writeFileSync(path, " ".repeat(padding) + '#[path = "' + declared + '.rs"] mod owned;');
    utimesSync(path, 1700000000, 1700000000);
    const report = await lintWorkspace({ root });
    const hits = report.issues.filter((i) => i.message.key === "issue.contract.rustModuleName");
    expect(hits.map((i) => i.message.params?.name)).toEqual([other]);
  }
});

it("agrees with Git when the global excludes file is overridden and info/exclude restores a name", () => {
  const { root, git } = repo();
  const configDir = mkdtempSync(join(tmpdir(), "chous-excludes-"));
  dirs.push(configDir);
  const config = join(configDir, "gitconfig");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const files = ["a.log", "a.tmp", "keep.log", "keep.tmp", "plain.txt"];
  for (const name of files) writeFileSync(join(root, name), "");
  for (const ext of ["log", "tmp"]) {
    const global = join(configDir, "shared-ignore");
    const local = join(configDir, "local-ignore");
    writeFileSync(global, "*." + ext + "\n");
    writeFileSync(local, (ext === "log" ? "*.tmp" : "*.log") + "\n");
    execFileSync("git", ["config", "--file", config, "core.excludesFile", global]);
    for (const override of [false, true]) {
      if (override) git("config", "--local", "core.excludesFile", local);
      for (const restore of ["log", "tmp"]) {
        writeFileSync(join(root, ".git/info/exclude"), "!keep." + restore + "\n");
        const visible = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root, env, encoding: "utf8" }).split("\0");
        const matcher = gitignoreMatcher(personalExcludes(root, env));
        expect(files.filter((name) => !matcher.ignores(name)).sort()).toEqual(visible.filter(Boolean).sort());
      }
      if (override) git("config", "--local", "--unset", "core.excludesFile");
    }
  }
});

it("non-object manifests preserve findings from independent files", async () => {
  const { root } = repo();
  writeFileSync(join(root, ".nvmrc"), "16");
  const run = async (value: unknown) => {
    writeFileSync(join(root, "package.json"), JSON.stringify(value));
    return (await lintWorkspace({ root, today: "2026-11-25" })).issues.map((i) => [i.displayPath, i.message]);
  };
  const expected = await run({});
  expect(expected.some(([path]) => path === ".nvmrc (Node 16)")).toBe(true);
  for (const v of [null, true, false, 0, 19, "", "plain", [], [null], [[], 3, {name: "x"}]]) {
    expect(await run(v)).toEqual(expected);
  }
});

it("selects root, workspace and nested rules independently for each supported project shape", () => {
  const { root } = repo();
  for (const manifest of [false, true]) {
    if (manifest) writeFileSync(join(root, "package.json"), "{}");
    for (const workspacePackage of [false, true]) for (const nestedProject of [false, true]) for (const monorepo of [false, true]) {
      const { rules, ids } = resolveTaste(root, { workspacePackage, nestedProject, monorepo });
      expect(ids).toEqual(["base", ...(manifest ? ["js"] : []), ...(manifest && monorepo ? ["monorepo"] : [])]);
      const inner = workspacePackage || nestedProject;
      expect(rules.filter((r) => r.kind === "measures")).toHaveLength(inner ? 0 : 1);
      expect(rules.find((r) => r.kind === "lifecycle")?.workflows).toBe(inner ? undefined : true);
      expect(rules.find((r) => r.kind === "leftover")?.rootDocs).toBe(!inner);
      expect(rules.filter((r) => r.kind === "manifest" && r.field === "packageManager")).toHaveLength(manifest && workspacePackage ? 1 : 0);
      expect(rules.filter((r) => r.kind === "workspace")).toHaveLength(manifest && monorepo ? 1 : 0);
    }
  }
});

it("retries a Rust scope after an interrupted read without caching a partial declaration set", () => {
  const rule = FACTS.find((fact) => fact.id === "rustModuleName")!;
  for (const failed of ["a.rs", "z.rs"]) {
    const all = new Set(["Cargo.toml", "a.rs", "z.rs", "Module.rs"]);
    let first = true;
    const f = { rel: "Module.rs", name: "Module.rs", dir: "", all, ours: () => true, text: () => "", read(path: string) {
      if (first && path === failed) { first = false; throw new Error("read interrupted"); }
      return path === "z.rs" ? '#[path = "Module.rs"]' : "";
    } };
    expect(() => rule.check(f)).toThrow("read interrupted");
    expect(rule.check(f)).toBeUndefined();
  }
});

it("keeps nested copy-group filenames in agent data and JSON when the visible summary reaches its item limit", async () => {
  for (const count of [2, 5, 49, 50, 51]) {
    const { root } = repo();
    const files = Array.from({ length: count }, (_, i) => "copy-" + String(i).padStart(2, "0") + ".bin");
    for (const name of files) writeFileSync(join(root, name), Buffer.alloc(8192, 65));
    const report = reportToJSON(await lintWorkspace({ root }), getT("en").t);
    const copies = report.findings.find((item) => item.key === "issue.measure.copies");
    expect(copies?.details?.groups).toEqual([{ files, bytes: 8192 }]);
    const { issues } = await checkWorkspaces({ workspaceRoots: [root], lang: "en" });
    const issue = issues.find((item) => item.items?.some((name) => name.trim() === files[0]));
    expect(issue?.items?.slice(1).map((item) => item.trim())).toEqual(files);
    const summary = formatAgentSummary("en", [issue!]);
    for (const [i, name] of files.entries()) expect(summary.includes(name)).toBe(i < 49);
  }
});

it("measures long sources unless the generated marker fits in the header, while retaining their copy group", async () => {
  const { root } = repo();
  const offsets = [0, 150, 1014, 1015, 1024];
  for (const offset of offsets) {
    const text = " ".repeat(offset) + "@generated\n" + "abc\n".repeat(1200);
    for (const name of ["a.ts", "b.ts"]) writeFileSync(join(root, name), text);
    const { issues } = await lintWorkspace({ root });
    const long = issues.find((i) => i.message.key === "issue.measure.longFiles");
    expect(Boolean(long)).toBe(offset + "@generated".length > 1024);
    expect(issues.find((i) => i.message.key === "issue.measure.copies")?.details?.groups)
      .toEqual([{ files: ["a.ts", "b.ts"], bytes: text.length }]);
  }
});

it("judges Go package clauses equally in short and measured sources on every scan", async () => {
  const { root } = repo();
  const path = join(root, "sample.go");
  for (const pad of ["", "//" + "字".repeat(1200) + "\n"]) {
    for (const [text, smell] of [
      ["package Bad_Name_test\n", true], ["package clean_test\n", false],
      ["// @generated\npackage Bad_Name\n", false], ["// no package clause\n", false],
    ] as const) {
      writeFileSync(path, text.startsWith("package") ? pad + text : text + pad);
      const { issues } = await lintWorkspace({ root });
      expect(issues.some((i) => i.message.key === "issue.contract.goPackageName")).toBe(smell);
    }
  }
});

it("counts line feeds and normalizes only adjacent CRLF bytes in mixed binary source content", async () => {
  const { root } = repo();
  for (const count of [999, 1000, 1001]) {
    const chunks = Array.from({ length: count }, (_, i) =>
      Buffer.from(i % 3 === 0 ? [0xff, 13, 13, 10] : i % 3 === 1 ? [0, 10] : [13, 10]));
    const bytes = Buffer.concat(chunks);
    writeFileSync(join(root, "mixed.ts"), bytes);
    const { issues } = await lintWorkspace({ root });
    const files = issues.find((i) => i.message.key === "issue.measure.longFiles")?.details?.files;
    const crlf = chunks.filter((part) => part.at(-2) === 13).length;
    expect(files).toEqual(count > 1000 ? [{ path: "mixed.ts", lines: count, bytes: bytes.length - crlf }] : undefined);
  }
});
