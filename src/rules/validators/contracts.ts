import { readText } from "../../fsutil";
import { resolve } from "node:path";
import type { ContractsRule } from "../../types";
import type { MessageKey } from "../../i18n";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";
import { FACTS } from "../../facts";
import { goPackageName } from "../../facts/tools/go/go";
import { rustPathNames } from "../../facts/tools/rust/rust";
import type { ContractFile } from "../../facts/kit";

/** Keep the contract evidence from an already-read source, without retaining the file body. */
export function rememberSource(context: RuleValidatorContext, rel: string, bytes: Buffer): void {
  if (rel.endsWith(".go")) {
    const name = goPackageName(bytes.toString("utf8"));
    // A regex capture can retain the entire decoded source as a sliced string.
    (context.goPackages ??= new Map()).set(rel, Buffer.from(name, "ascii").toString("ascii"));
  } else if (rel.endsWith(".rs")) {
    (context.rustPathNames ??= new Map()).set(rel, bytes.includes("#[path") ? rustPathNames(bytes.toString("utf8")) : []);
  }
}

/** Runs every contract over each file: the facts in src/facts/. */
export function checkContracts(rule: ContractsRule, context: RuleValidatorContext): void {
  const { snapshot, root } = context;
  const files = [...snapshot.byRel.values()].filter((e) => !e.isDir);
  const all = new Set(files.map((e) => e.relPath));

  const groups = new Map<string, { contract: (typeof FACTS)[number]; count: number; first: string; params: Record<string, string | number>; files: string[] }>();

  for (const entry of files) {
    const rel = entry.relPath;
    if (snapshot.notOurs.test(rel)) continue;
    let text: string | undefined;
    const file: ContractFile = {
      rel,
      name: entry.name,
      dir: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
      text: () => (text ??= readText(entry.absPath)),
      all,
      goPackageName: context.goPackages?.get(rel),
      rustPathNames: context.rustPathNames,
      ours: (other) => !context.snapshot.notOurs.test(other),
      read: (other) => (all.has(other) ? readText(resolve(root, other)) : ""),
    };
    for (const contract of FACTS) {
      if (!contract.match.test(rel)) continue;
      let params: ReturnType<typeof contract.check>;
      try {
        params = contract.check(file);
      } catch {
        continue; // a file no fact can read (a malformed manifest) says nothing about the others
      }
      if (!params) continue;
      if (contract.groupBy && (!context.perFileContracts || contract.aboutGroup)) {
        const key = `${contract.id}:${contract.groupBy(rel, file)}`;
        const group = groups.get(key);
        if (group) {
          group.count++;
          group.files.push(rel);
        } else groups.set(key, { contract, count: 1, first: rel, params, files: [rel] });
        continue;
      }

      context.rawIssues.push(issueFromRule(rule, {
        path: `${entry.absPath}#${contract.id}`,
        displayPath: rel,
        message: { key: `issue.contract.${contract.id}` as MessageKey, params: contract.groupBy ? { ...params, count: 1 } : params },
        value: contract.value,
      }));
    }
  }

  for (const [key, { contract, count, first, params, files: grouped }] of groups) {
    // One file names itself; several are named by what they share.
    const where = count === 1 && !contract.aboutGroup ? first : key.slice(contract.id.length + 1);
    context.rawIssues.push(issueFromRule(rule, {
      path: `${resolve(root, where)}#${contract.id}`,
      displayPath: where,
      message: { key: `issue.contract.${contract.id}` as MessageKey, params: { ...params, count } },
      value: contract.value,
      // The snapshot is walked concurrently: sorted, the same repository lists the same files in the same order.
      ...(count > 1 ? { details: { files: grouped.sort() } } : {}),
    }));
  }
}
