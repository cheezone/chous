import { resolve } from "node:path";
import type { NoFilesRule } from "../../types";
import type { RuleValidatorContext } from "./types";
import { issueFromRule } from "./types";
import { toDisplayPath } from "../../fsutil";

/** Paths that must not exist. The message is the rule's reason. */
export function checkNo(rule: NoFilesRule, context: RuleValidatorContext): void {
  const { root, snapshot, rawIssues } = context;

  const anywhere = rule.names.every((n) => n.startsWith("**/"));
  for (const match of snapshot.match(rule.names, { onlyFiles: false })) {
    const abs = resolve(root, match);
    // Test inputs may hold anything, even a `desktop.ini` (Zig tests one).
    if (anywhere && context.snapshot.notOurs.test(toDisplayPath(abs, root))) continue;

    rawIssues.push(issueFromRule(rule, {
      path: abs,
      displayPath: toDisplayPath(abs, root),
      message: { key: "issue.no.because", params: { reason: { t: rule.reason! } } },
      reason: false,
    }));
  }
}
