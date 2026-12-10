import { hash } from "node:crypto";
import type { VfsEntry } from "../../vfs/snapshot";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { hashFile, readBytes, readBytesAsync, READ_LIMIT } from "../../fsutil";
import type { IssueMessage, MeasuresRule, Value, Verdict } from "../../types";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";
import { MEASURES, ROOT_CONTRACT_DOCS } from "../../taste/hygiene";
import { isSourceFile } from "../../taste/source-extensions";
import { GENERATED } from "../../facts/kit";
import { rememberSource } from "./contracts";

const kib = (bytes: number) => Math.max(1, Math.round(bytes / 1024));

/** One file on disk, however many paths reach it (a tracked symlink to it is the same file), and its size. */
async function identity(entry: VfsEntry): Promise<{ id: string; size: number } | undefined> {
  if (entry.stagedBlob) return { id: entry.relPath, size: entry.stagedBlob.size };
  try {
    const s = await stat(entry.absPath, { bigint: true });
    return { id: `${s.dev}:${s.ino}`, size: Number(s.size) };
  } catch {
    return undefined;
  }
}

/** Limit outstanding reads and preserve the snapshot's order. */
async function* batches<T, R>(items: T[], width: number, read: (item: T) => Promise<R>, bytes?: (item: T) => number) {
  for (let offset = 0; offset < items.length;) {
    let end = offset + 1;
    let pendingBytes = bytes?.(items[offset]!) ?? 0;
    while (end < items.length && end - offset < width) {
      const next = bytes?.(items[end]!) ?? 0;
      if (pendingBytes + next > READ_LIMIT * 2) break;
      pendingBytes += next;
      end++;
    }
    const batch = items.slice(offset, end);
    offset = end;
    const values = await Promise.all(batch.map(read));
    for (let i = 0; i < batch.length; i++) yield [batch[i]!, values[i]!] as const;
  }
}

/**
 * Directories that copy each other: `apps/a/src` and `apps/b/src` hold the
 * same relative paths, most of them byte for byte, and some changed on one
 * side since. Found from paths and bytes alone. Candidates come from the
 * paths few directories share (`index.ts` or `package.json`, everywhere,
 * pairs nothing); a candidate is then judged on everything both hold. Only
 * the outermost pair is kept (`apps/a`, not also `apps/a/src`), and
 * directories copied from one another are one set, as long as the whole set
 * still is mostly the same; a set that is not stays apart.
 */
export function mirrorSets(sizes: Map<string, number>, hash: (rel: string) => string | undefined) {
  const FANOUT = 8;
  const index = new Map<string, string[] | null>();
  for (const rel of sizes.keys()) {
    for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) {
      const dir = rel.slice(0, i);
      const rest = rel.slice(i + 1);
      const list = index.get(rest);
      if (list === null) continue;
      if (!list) index.set(rest, [dir]);
      else if (list.length >= FANOUT) index.set(rest, null);
      else list.push(dir);
    }
  }
  const pairs = new Map<string, { a: string; b: string; seen: number }>();
  for (const list of index.values()) {
    if (!list || list.length < 2) continue;
    const dirs = [...list].sort();
    for (let i = 0; i < dirs.length; i++) {
      for (let j = i + 1; j < dirs.length; j++) {
        const [a, b] = [dirs[i]!, dirs[j]!];
        if (b.startsWith(`${a}/`)) continue; // a directory and one inside it
        const key = `${a}\u0000${b}`;
        const pair = pairs.get(key) ?? { a, b, seen: 0 };
        pair.seen++;
        pairs.set(key, pair);
      }
    }
  }
  const depth = (p: { a: string; b: string }) => p.a.split("/").length + p.b.split("/").length;
  const candidates = [...pairs.values()]
    .filter((p) => p.seen >= MEASURES.mirrorFiles)
    .sort((x, y) => depth(x) - depth(y) || x.a.localeCompare(y.a) || x.b.localeCompare(y.b));

  // What each candidate directory holds, in full: common paths count once a pair is judged.
  const wanted = new Set(candidates.flatMap((p) => [p.a, p.b]));
  const covered = new Map<string, number[]>();
  if (!wanted.size) return { sets: [], covered };
  const contents = new Map<string, Set<string>>();
  for (const rel of sizes.keys()) {
    for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) {
      const dir = rel.slice(0, i);
      if (!wanted.has(dir)) continue;
      const set = contents.get(dir) ?? new Set<string>();
      set.add(rel.slice(i + 1));
      contents.set(dir, set);
    }
  }
  /** The paths two or more of `dirs` hold, which of them are the same in all, and whether that is most of them. */
  const judge = (dirs: string[]) => {
    const count = new Map<string, number>();
    for (const d of dirs) for (const r of contents.get(d) ?? []) count.set(r, (count.get(r) ?? 0) + 1);
    const changed: string[] = [];
    const identical: string[] = [];
    for (const rest of [...count].filter(([, n]) => n >= 2).map(([r]) => r).sort()) {
      const holders = dirs.filter((d) => contents.get(d)?.has(rest)).map((d) => `${d}/${rest}`);
      const first = holders[0]!;
      if (holders.length === dirs.length && holders.every((p) => sizes.get(p) === sizes.get(first))) {
        const digest = hash(first);
        if (digest !== undefined && holders.every((p) => p === first || hash(p) === digest)) {
          identical.push(rest);
          continue;
        }
      }
      changed.push(rest);
    }
    const shared = identical.length + changed.length;
    const smallest = Math.min(...dirs.map((d) => contents.get(d)!.size));
    const ok = identical.length >= MEASURES.mirrorFiles && identical.length * 2 >= shared && shared * 2 >= smallest;
    return { dirs: [...dirs].sort(), identical, changed, count, ok };
  };

  const sets: Array<Set<string> | undefined> = [];
  const setsOf = (dir: string) => sets.flatMap((s, i) => (s?.has(dir) ? [i] : []));
  // `apps/a/src` and `apps/b/src` say again what `apps/a` and `apps/b`, in one set, already say.
  const inside = ({ a, b }: { a: string; b: string }) => {
    for (let i = a.indexOf("/"); i > 0; i = a.indexOf("/", i + 1)) {
      const [x, offset] = [a.slice(0, i), a.slice(i)];
      if (!b.endsWith(offset)) continue;
      const y = b.slice(0, b.length - offset.length);
      if (sets.some((s) => s?.has(x) && s.has(y))) return true;
    }
    return false;
  };
  for (const p of candidates) {
    if (inside(p) || !judge([p.a, p.b]).ok) continue;
    const touching = [...new Set([...setsOf(p.a), ...setsOf(p.b)])];
    const merged = new Set<string>([p.a, p.b, ...touching.flatMap((i) => [...sets[i]!])]);
    if (touching.length && judge([...merged]).ok) {
      for (const i of touching) sets[i] = undefined;
      sets.push(merged);
    } else sets.push(new Set([p.a, p.b]));
  }

  // A duplicate group is explained only if all files share a single mirror set and relative path.
  let copyId = 0;
  let differentPathBudget = 128;
  const result = sets.flatMap((s) => {
    if (!s) return [];
    const { dirs, identical, changed, count } = judge([...s]);
    for (const rest of identical) {
      copyId++;
      for (const d of dirs) {
        if (!contents.get(d)?.has(rest)) continue;
        const path = `${d}/${rest}`;
        const ids = covered.get(path);
        if (ids) ids.push(copyId);
        else covered.set(path, [copyId]);
      }
    }
    // Only compare unmatched paths after the directories qualify as copies.
    const unmatched = new Map<number, Array<{ dir: string; path: string }>>();
    for (const dir of dirs) {
      for (const rest of contents.get(dir)!) {
        if (count.get(rest) !== 1) continue;
        const path = `${dir}/${rest}`;
        const size = sizes.get(path)!;
        if (size === 0) continue;
        const batch = unmatched.get(size) ?? [];
        batch.push({ dir, path });
        unmatched.set(size, batch);
      }
    }
    const batches = [...unmatched.values()].filter((batch) => batch.some(({ dir }) => dir !== batch[0]!.dir));
    const candidates = batches.reduce((total, batch) => total + batch.length, 0);
    const mirror = { dirs, same: identical.length, differ: changed.length, changed };
    if (candidates > differentPathBudget) return [mirror];
    differentPathBudget -= candidates;
    const differentPaths: string[][] = [];
    for (const batch of batches) {
      for (const [digest, matches] of Map.groupBy(batch, ({ path }) => hash(path))) {
        if (digest !== undefined && matches.some(({ dir }) => dir !== matches[0]!.dir)) {
          differentPaths.push(matches.map(({ path }) => path).sort());
        }
      }
    }
    differentPaths.sort((a, b) => a[0]!.localeCompare(b[0]!));
    return [{ ...mirror, ...(differentPaths.length ? { differentPaths } : {}) }];
  });
  result.sort((x, y) => y.same + y.differ - (x.same + x.differ) || x.dirs[0]!.localeCompare(y.dirs[0]!));
  return { sets: result, covered };
}

/** LF and CRLF each end at an LF, so occurrences of either delimiter cannot overlap. */
function countDelimiter(text: string, delimiter: "\n" | "\r\n"): number {
  let count = 0;
  for (let i = text.indexOf(delimiter); i >= 0; i = text.indexOf(delimiter, i + delimiter.length)) count++;
  return count;
}

/**
 * What can be counted in any repository, in any language, without knowing a
 * tool: how long source files are, how many sit in one directory, how crowded
 * the root is, which files are copies of each other, how much agents are told
 * to read every session, and what GitHub will not take. The numbers are
 * chous's stance (taste/hygiene.ts, `MEASURES`); what a long file means is for
 * a person or an agent, who must not split files mechanically.
 */
export async function checkMeasures(rule: MeasuresRule, context: RuleValidatorContext): Promise<void> {
  const { root, snapshot, rawIssues } = context;

  const report = (path: string, displayPath: string, message: IssueMessage, verdict: Verdict, value: Value, details?: Record<string, unknown>) => {
    rawIssues.push(issueFromRule(rule, { path, displayPath, message, verdict, value, ...(details ? { details } : {}) }));
  };

  const files = [...snapshot.byRel.values()].filter((e) => !e.isDir).sort((a, b) => a.relPath.localeCompare(b.relPath));
  const seen = new Set<string>();
  const sources: VfsEntry[] = [];
  const long: Array<{ path: string; lines: number; bytes: number }> = [];
  const perDir = new Map<string, number>();
  const bySize = new Map<number, string[]>();
  const ours = new Map<string, number>();
  let rootFiles = 0;

  for await (const [entry, file] of batches(files, 32, identity)) {
    const rel = entry.relPath;
    if (!file || seen.has(file.id)) continue;
    seen.add(file.id);
    const { size } = file;

    // Every file of the history counts here, whoever wrote it.
    if (size >= MEASURES.hugeBytes) {
      report(resolve(root, rel), rel, { key: "issue.measure.hugeFile", params: { size: Math.floor(size / 1024 / 1024) } }, "smell", "cleanliness");
    }
    if (!rel.includes("/")) rootFiles++;
    if (snapshot.notOurs.test(rel)) continue;
    ours.set(rel, size);

    // Copies: large files, and instructions at any size (a CLAUDE.md that repeats AGENTS.md).
    // A README or LICENSE in every package is what their hosts ask for.
    const instructions = MEASURES.instructions.test(rel);
    if (size > 0 && (instructions || (size >= MEASURES.duplicateBytes && !ROOT_CONTRACT_DOCS.test(entry.name)))) {
      const same = bySize.get(size);
      if (same) same.push(rel);
      else bySize.set(size, [rel]);
    }

    if (instructions) {
      const lines = countDelimiter(readBytes(entry.absPath, 4 * 1024 * 1024).toString("latin1"), "\n");
      if (lines > MEASURES.instructionLines) {
        report(resolve(root, rel), rel, { key: "issue.measure.instructions", params: { lines, limit: MEASURES.instructionLines } }, "review", "order");
      }
      continue;
    }

    if (!isSourceFile(entry.name)) continue;
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "./";
    perDir.set(dir, (perDir.get(dir) ?? 0) + 1);
    // A newline takes at least one byte. Files this small cannot exceed either limit.
    if (size <= MEASURES.sourceLines && size <= MEASURES.sourceBytes) continue;
    sources.push(entry);
  }

  const hashes = new Map<string, string | undefined>();
  for (const entry of files) if (entry.stagedBlob) hashes.set(entry.relPath, entry.stagedBlob.oid);
  const bytesToRead = (entry: VfsEntry) => Math.min(ours.get(entry.relPath)!, READ_LIMIT);
  for await (const [entry, text] of batches(sources, 8, (entry) => readBytesAsync(entry.absPath, bytesToRead(entry)), bytesToRead)) {
    const rel = entry.relPath;
    const size = ours.get(rel)!;
    // Reuse a complete read for same-size copy candidates. Prefixes still need a full hash.
    if (!entry.stagedBlob && (bySize.get(size)?.length ?? 0) > 1 && text.length === size && size < READ_LIMIT) {
      hashes.set(rel, hash("sha256", text));
    }
    // PureBasic shares .pb with binary Protobuf data.
    if (entry.name.toLowerCase().endsWith(".pb") && text.subarray(0, 8192).includes(0)) {
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "./";
      perDir.set(dir, perDir.get(dir)! - 1);
      continue;
    }
    if (text.length === Math.min(size, READ_LIMIT)) rememberSource(context, rel, text);
    if (GENERATED.test(text.subarray(0, 1024).toString("latin1"))) continue;
    // Latin-1 maps every byte to one code unit, including invalid UTF-8.
    const content = text.toString("latin1");
    const lines = countDelimiter(content, "\n");
    if (lines <= MEASURES.sourceLines && size <= MEASURES.sourceBytes) continue;
    const bytes = size - countDelimiter(content, "\r\n");
    if (lines > MEASURES.sourceLines || bytes > MEASURES.sourceBytes) long.push({ path: rel, lines, bytes });
  }

  if (long.length) {
    long.sort((a, b) => b.lines - a.lines || b.bytes - a.bytes || a.path.localeCompare(b.path));
    report(`${root}#measure:long`, "./", { key: "issue.measure.longFiles", params: { count: long.length, lines: MEASURES.sourceLines, kib: kib(MEASURES.sourceBytes) } }, "review", "order", { files: long });
  }
  const flat = [...perDir].filter(([, n]) => n > MEASURES.filesPerDir).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (flat.length) {
    report(`${root}#measure:flat`, "./", { key: "issue.measure.flatDirs", params: { count: flat.length, limit: MEASURES.filesPerDir } }, "review", "order", { dirs: flat.map(([path, files]) => ({ path, files })) });
  }
  if (rootFiles > MEASURES.rootFiles) {
    report(`${root}#measure:root`, "./", { key: "issue.measure.crowdedRoot", params: { count: rootFiles, limit: MEASURES.rootFiles } }, "review", "order");
  }

  // Fall back to streaming for unmeasured files and files above the read limit.
  const hashOf = (rel: string) => {
    if (!hashes.has(rel)) hashes.set(rel, hashFile(resolve(root, rel)));
    return hashes.get(rel);
  };
  const groups: Array<{ files: string[]; bytes: number }> = [];
  for (const [bytes, paths] of bySize) {
    if (paths.length < 2) continue;
    // Different prefixes rule out a copy. Verify every remaining candidate with the whole-file hash.
    let candidates: Iterable<string[]> = [paths];
    if (bytes >= 1024 * 1024 && paths.some((rel) => !hashes.has(rel))) {
      const prefixes = Map.groupBy(paths, (rel) => {
        const head = readBytes(resolve(root, rel), 4096);
        return head.length === 4096 ? hash("sha256", head) : undefined;
      });
      if (!prefixes.has(undefined)) candidates = prefixes.values();
    }
    for (const batch of candidates) {
      if (batch.length < 2) continue;
      for (const [digest, same] of Map.groupBy(batch, hashOf)) {
        if (digest && same.length > 1) groups.push({ files: same, bytes });
      }
    }
  }
  // Whole directories copied: one finding for them, and their files leave the list of copies.
  const mirrors = mirrorSets(ours, hashOf);
  if (mirrors.sets.length) {
    report(`${root}#measure:mirrors`, "./", { key: "issue.measure.mirrors", params: { count: mirrors.sets.length } }, "review", "order", { mirrors: mirrors.sets });
  }
  const remaining = groups.filter(({ files }) => !mirrors.covered.get(files[0]!)?.some(
    (id) => files.every((f) => mirrors.covered.get(f)?.includes(id)),
  ));
  if (remaining.length) {
    // The copies that cost the most first.
    remaining.sort((a, b) => b.bytes * (b.files.length - 1) - a.bytes * (a.files.length - 1) || a.files[0]!.localeCompare(b.files[0]!));
    report(`${root}#measure:copies`, "./", { key: "issue.measure.copies", params: { count: remaining.length } }, "review", "order", { groups: remaining });
  }
}
