import type { Issue, IssueMessage, Rule, Value, Verdict } from "../../types";
import type { MessageKey } from "../../i18n";
import type { ProjectLock } from "../../vfs/lockfile";
import type { WorkspaceSnapshot } from "../../vfs/snapshot";

/** What every validator gets. The workspace is read through `snapshot`. */
export interface RuleValidatorContext {
  root: string;
  snapshot: WorkspaceSnapshot;
  rawIssues: Issue[];
  lockfiles: Map<string, ProjectLock>;
  /** The discovered workspace root, for a member sharing its lockfile. */
  workspaceRoot?: string;
  /** Git invocation directory, relative to the scan root with a trailing slash. */
  workspaceBoundary?: string;
  /** Compare file findings before directory grouping can hide a new member. */
  perFileContracts?: boolean;
  /** Runtime configuration inherited from this directory in a narrowed scan. */
  runtimeFiles?: ReadonlySet<string>;
  goPackages?: Map<string, string>;
  rustPathNames?: Map<string, string[]>;
  /** YYYY-MM-DD; defaults to the real date. Lets tests pin "now". */
  today?: string;
}

/** Build an issue that inherits the rule's source, reason, value and verdict. */
export function issueFromRule(
  rule: Rule,
  partial: {
    path: string;
    displayPath: string;
    /** Appended to the path as ` (label)`: say so, so the report can tell it from a name with brackets. */
    label?: string;
    message: IssueMessage;
    verdict?: Verdict;
    /** When one rule reports for another value (a crowded root is disorder, not dirt). */
    value?: Value;
    /** `false` keeps the rule's reason out (when the message already says it). */
    reason?: MessageKey | false;
    /** Every fact behind the finding, untruncated, for `--json`. */
    details?: Record<string, unknown>;
  },
): Issue {
  const reason = partial.reason === false ? undefined : (partial.reason ?? rule.reason);
  return {
    ruleKind: rule.kind,
    ruleSource: rule.source,
    ...(reason ? { reason } : {}),
    path: partial.path,
    displayPath: partial.label === undefined ? partial.displayPath : `${partial.displayPath} (${partial.label})`,
    ...(partial.label === undefined ? {} : { label: partial.label }),
    message: partial.message,
    verdict: rule.verdict ?? partial.verdict ?? "smell",
    value: partial.value ?? rule.value,
    ...(partial.details ? { details: partial.details } : {}),
  };
}
