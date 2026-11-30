// node scripts/bench-repos.mjs BASELINE_CLI PREVIOUS_CLI CANDIDATE_CLI CHECKOUT...
// A folder containing repositories is benchmarked with "chous scan". Each input writes one JSON line.
// Compare builds reporting the same package version.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const [baseline, previous, candidate, ...repos] = process.argv.slice(2);
if (!repos.length) throw new Error("Expected three built CLI paths followed by at least one checkout");
const builds = [baseline, previous, candidate].map((file) => resolve(file));
const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

for (const repo of repos) {
  const cwd = resolve(repo);
  const git = (...args) => execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  const repository = existsSync(join(cwd, ".git"));
  const metadata = repository ? {
    commit: git("rev-parse", "HEAD").toString().trim(),
    tracked: git("ls-files", "-z").reduce((count, byte) => count + Number(byte === 0), 0),
  } : {};
  const args = repository ? ["--json"] : ["scan", ".", "--json"];
  let reference;
  const samples = builds.map(() => []);
  function scan(build) {
    const start = performance.now();
    const run = spawnSync(process.execPath, [builds[build], ...args], { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
    const ms = performance.now() - start;
    if (run.error) throw run.error;
    assert.equal(run.stderr, "", cwd);
    const report = JSON.parse(run.stdout);
    assert.equal(run.status, report.counts.smells ? 1 : 0, cwd);
    // Finding order can follow filesystem enumeration. Preserve every detail within each finding.
    report.findings = report.findings.map((item) => JSON.stringify(item)).sort();
    reference ??= report;
    assert.deepEqual(report, reference, cwd);
    return ms;
  }
  for (const build of orders[0]) scan(build);
  for (const order of orders) for (const build of order) samples[build].push(scan(build));
  const [baselineMs, previousMs, candidateMs] = samples;
  console.log(JSON.stringify({ cwd, ...metadata, counts: reference.counts, baselineMs, previousMs, candidateMs }));
}
