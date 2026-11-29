import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { mirrorSets } from "../../src/rules/validators/measures";
import { trackedPaths } from "../../src/vfs/git-index";
import { buildWorkspaceSnapshot, createMemorySnapshot, projectSnapshots } from "../../src/vfs/snapshot";
import { checkWorkspaces, formatAgentSummary } from "../../src/agents/core";
import { createColorizer } from "../../src/color";
import { hashFile, readBytes } from "../../src/fsutil";
import { getT } from "../../src/i18n";
import { lintWorkspace } from "../../src/rules/lint";
import { reportToJSON, renderReport } from "../../src/rules/report";
import { enginesMajors } from "../../src/rules/validators/lifecycle";
import { lintRepos, reposBelow } from "../../src/scan";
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
