// node scripts/bench-repos.mjs BASELINE_CLI PREVIOUS_CLI CANDIDATE_CLI [--synthetic | [--staged] CHECKOUT...]
// Each scenario writes a JSON line. Redirect stdout to retain the raw measurements.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";

const [baseline, previous, candidate, ...inputs] = process.argv.slice(2);
const synthetic = inputs[0] === "--synthetic";
const staged = inputs[0] === "--staged";
const repos = staged ? inputs.slice(1) : inputs;
if (!candidate || !repos.length || (synthetic && repos.length !== 1)) {
  throw new Error("Expected three CLI paths and --synthetic or checkout paths");
}
const builds = [baseline, previous, candidate].map((file) => resolve(file));
const buildHashes = builds.map((file) => hash("sha256", readFileSync(file)));
const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const root = mkdtempSync(join(tmpdir(), "chous-bench-"));
const gitEnv = {
  ...process.env, GIT_CONFIG_GLOBAL: join(root, "no-global-config"), GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
const git = (cwd, args, input) => execFileSync("git", [
  "-c", "user.name=Benchmark", "-c", "user.email=benchmark@example.invalid", "-c", "commit.gpgsign=false",
  "-c", "core.autocrlf=false", ...args,
], { cwd, env: gitEnv, input, maxBuffer: 64 * 1024 * 1024 });

function fixtures() {
  const files = join(root, "sources");
  const large = join(root, "large-sources");
  const index = join(root, "narrow-index");
  const asset = join(root, "large-staged");
  for (const dir of [files, large, index, asset]) {
    mkdirSync(dir);
    git(dir, ["init", "-q", "--object-format=sha1"]);
  }
  for (let i = 0; i < 9000; i++) {
    const dir = join(files, "src", String(Math.floor(i / 40)));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "file-" + i + ".ts"), ("export const value = " + i + ";\n").repeat(i % 3 === 0 ? 85 : 5));
  }
  for (let i = 0; i < 8; i++) {
    const file = join(large, "file-" + i + ".ts");
    closeSync(openSync(file, "wx"));
    truncateSync(file, 16 * 1024 * 1024 + i);
  }
  for (const dir of [files, large]) {
    git(dir, ["add", "."]);
    git(dir, ["commit", "-qm", "Fixture"]);
  }
  const blob = git(index, ["hash-object", "-w", "--stdin"], "fixture\n").toString().trim();
  const entries = Array.from({ length: 30_000 }, (_, i) => "100644 " + blob + "\tdata/" + i + ".dat\n").join("");
  git(index, ["update-index", "--index-info"], entries);
  const tree = git(index, ["write-tree"]).toString().trim();
  const commit = git(index, ["commit-tree", tree, "-m", "Fixture"]).toString().trim();
  git(index, ["update-ref", "HEAD", commit]);
  writeFileSync(join(index, "package.json"), '{"name":"synthetic-benchmark"}');
  git(index, ["add", "package.json"]);
  git(asset, ["commit", "-q", "--allow-empty", "-m", "Fixture"]);
  const blobFile = join(asset, "asset.dat");
  closeSync(openSync(blobFile, "wx"));
  truncateSync(blobFile, 64 * 1024 * 1024);
  git(asset, ["add", "asset.dat"]);
  return [
    { cwd: files, mode: "full" }, { cwd: large, mode: "full" },
    { cwd: index, mode: "staged" }, { cwd: asset, mode: "staged" },
  ];
}

function temporaryBytes(dir) {
  let bytes = 0;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, name.name);
    try {
      if (name.isDirectory()) bytes += temporaryBytes(path);
      else if (name.isFile()) bytes += statSync(path).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // The child may remove its snapshot while it is sampled.
    }
  }
  return bytes;
}

const preload = "data:text/javascript," + encodeURIComponent(
  'import {writeFileSync} from "node:fs"; process.once("beforeExit", () => ' +
  'writeFileSync(process.env.CHOUS_BENCH_RSS, String(process.resourceUsage().maxRSS * 1024)));',
);

async function scan(build, cwd, args) {
  const work = mkdtempSync(join(root, "sample-"));
  const scratch = join(work, "scratch");
  const rss = join(work, "rss");
  mkdirSync(scratch);
  const start = performance.now();
  let peakTempBytesSampled = 0;
  const child = spawn(process.execPath, ["--import", preload, build, ...args], {
    cwd, env: { ...gitEnv, TMPDIR: scratch, TMP: scratch, TEMP: scratch, CHOUS_BENCH_RSS: rss },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const output = [];
  const errors = [];
  let size = 0;
  child.stdout.on("data", (chunk) => {
    size += chunk.length;
    if (size > 128 * 1024 * 1024) child.kill();
    else output.push(chunk);
  });
  child.stderr.on("data", (chunk) => errors.push(chunk));
  let samplingError;
  const sampler = setInterval(() => {
    try {
      peakTempBytesSampled = Math.max(peakTempBytesSampled, temporaryBytes(scratch));
    } catch (error) {
      samplingError = error;
      child.kill();
    }
  }, 40);
  const timeout = setTimeout(() => child.kill(), 180_000);
  try {
    const status = await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("close", done);
    });
    const ms = performance.now() - start;
    if (samplingError) throw samplingError;
    assert.notEqual(status, null, "Benchmark process timed out or was killed");
    assert.equal(Buffer.concat(errors).toString(), "", cwd);
    const report = JSON.parse(Buffer.concat(output).toString());
    assert.equal(status, report.counts.smells ? 1 : 0, cwd);
    const nodePeakRssBytes = Number(readFileSync(rss, "utf8"));
    assert.ok(Number.isFinite(nodePeakRssBytes) && nodePeakRssBytes > 0);
    return { report, sample: { ms: Math.round(ms * 10) / 10, nodePeakRssBytes, peakTempBytesSampled } };
  } finally {
    clearInterval(sampler);
    clearTimeout(timeout);
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  const scenarios = synthetic ? fixtures() : repos.map((repo) => {
    const cwd = resolve(repo);
    return { cwd, mode: staged ? "staged" : existsSync(join(cwd, ".git")) ? "full" : "repos" };
  });
  for (const { cwd, mode } of scenarios) {
    const repository = existsSync(join(cwd, ".git"));
    const metadata = repository ? {
      commit: git(cwd, ["rev-parse", "HEAD"]).toString().trim(),
      tracked: git(cwd, ["ls-files", "-z"]).reduce((count, byte) => count + Number(byte === 0), 0),
    } : {};
    const args = [...(mode === "repos" ? ["scan", "."] : mode === "staged" ? ["--staged"] : []), "--json", "-l", "en"];
    const samples = builds.map(() => []);
    const versions = [];
    let reference;
    for (const [i, order] of [orders[0], ...orders].entries()) for (const build of order) {
      const { report, sample } = await scan(builds[build], cwd, args);
      versions[build] = report.version;
      delete report.version;
      delete report.root;
      report.findings = report.findings.map((item) => JSON.stringify(item)).sort();
      reference ??= report;
      assert.deepEqual(report, reference, "Findings differ for " + basename(cwd));
      if (i) samples[build].push(sample);
    }
    console.log(JSON.stringify({
      schema: 1, scenario: basename(cwd), mode, node: process.version, platform: process.platform, arch: process.arch,
      ...metadata, counts: reference.counts, builds: versions.map((version, i) => ({ version, cliSha256: buildHashes[i], samples: samples[i] })),
    }));
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
