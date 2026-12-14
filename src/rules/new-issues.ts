import { resolve } from "node:path";
import type { Issue, LintResult } from "../types";

// Validators append the subject (dependency, runtime release, language, etc.)
// to the absolute path. Keep that suffix, but never compare checkout prefixes.
function identity(root: string, issue: Issue): string {
  const params = issue.message.params;
  return JSON.stringify([
    issue.verdict, issue.ruleKind, issue.message.key, issue.path.slice(root.length),
    params?.other, params?.version, params?.name, params?.className,
  ]);
}

function hasAddition(before: string[], after: string[]): boolean {
  const known = new Set(before);
  return after.some((item) => !known.has(item));
}

// Each copy or mirror set is a relationship. Removing a member from a set
// doesn't make the remaining files newly identical.
function newGroups<T>(before: T[], after: T[], names: (group: T) => string[]): T[] {
  const byMember = new Map<string, Set<string>[]>();
  for (const group of before) {
    const members = new Set(names(group));
    for (const member of members) {
      const groups = byMember.get(member) ?? [];
      groups.push(members);
      byMember.set(member, groups);
    }
  }
  return after.filter((group) => {
    const members = names(group);
    return !byMember.get(members[0]!)?.some((old) => members.every((name) => old.has(name)));
  });
}

/** Lists of independent findings keep only the new items, including in JSON and plural counts. */
function withItems(issue: Issue, field: string, items: unknown[]): Issue | undefined {
  if (!items.length) return undefined;
  const { message } = issue;
  return {
    ...issue, details: { ...issue.details, [field]: items },
    message: message.params?.count === undefined ? message
      : { ...message, params: { ...message.params, count: items.length } },
  };
}

function difference(before: Issue, after: Issue): Issue | undefined {
  const old = before.details ?? {};
  const next = after.details ?? {};
  const params = after.message.params;
  const previous = before.message.params;
  switch (after.message.key) {
    case "issue.measure.longFiles":
    case "issue.measure.flatDirs":
    case "issue.twins.longPath":
    case "issue.leftover.conflictMarkers": {
      const field = after.message.key === "issue.measure.flatDirs" ? "dirs" : "files";
      type Entry = { path: string };
      const known = new Set((old[field] as Entry[]).map((item) => item.path));
      return withItems(after, field, (next[field] as Entry[]).filter((item) => !known.has(item.path)));
    }
    case "issue.measure.copies":
    case "issue.measure.mirrors": {
      const copies = after.message.key === "issue.measure.copies";
      const field = copies ? "groups" : "mirrors";
      const member = copies ? "files" : "dirs";
      type Group = Record<string, string[]>;
      return withItems(after, field, newGroups(old[field] as Group[], next[field] as Group[], (group) => group[member]!));
    }
    case "issue.leftover.undeclaredSubmodule": {
      const known = new Set(old.files as string[]);
      return withItems(after, "files", (next.files as string[]).filter((file) => !known.has(file)));
    }
    // For a single conflict or threshold violation, retain its supporting evidence.
    case "issue.manifest.multipleLockfiles":
    case "issue.workspace.duplicateNames":
      return hasAddition(old.files as string[], next.files as string[]) ? after : undefined;
    case "issue.leftover.rootDocs":
      return hasAddition(old.docs as string[], next.docs as string[]) ? after : undefined;
    case "issue.twins.styles":
    case "issue.twins.dirStyles": {
      const names = (styles: unknown) => Object.values(styles as Record<string, string[]>).flat();
      return hasAddition(names(old.styles), names(next.styles)) ? after : undefined;
    }
    case "issue.workspace.drift": {
      const paths = (versions: unknown) => (versions as { path: string }[]).map((v) => v.path);
      return hasAddition(paths(old.versions), paths(next.versions)) ||
        hasAddition(String(previous?.majors).split(", "), String(params?.majors).split(", ")) ? after : undefined;
    }
    case "issue.lifecycle.declared":
      return hasAddition(String(previous?.versions).split(", "), String(params?.versions).split(", ")) ? after : undefined;
    default:
      return undefined;
  }
}

export function newIssues(before: LintResult, after: LintResult): Issue[] {
  const known = new Map<string, Issue>();
  // A second ignored file can change a single-file report into a directory report.
  const ignored = new Set<string>();
  for (const issue of before.issues) {
    if (issue.message.key === "issue.leftover.ignoredTracked") {
      for (const file of issue.details!.files as string[]) ignored.add(file);
    } else known.set(identity(before.root, issue), issue);
  }
  const result: Issue[] = [];
  for (const issue of after.issues) {
    if (issue.message.key === "issue.leftover.ignoredTracked") {
      const files = issue.details!.files as string[];
      const added = files.filter((file) => !ignored.has(file));
      if (added.length === files.length) result.push(issue);
      else if (added.length) {
        const displayPath = added.length === 1 ? added[0]! : issue.displayPath;
        result.push({ ...issue, displayPath, path: resolve(after.root, displayPath), details: { files: added } });
      }
      continue;
    }
    const old = known.get(identity(after.root, issue));
    const added = old ? difference(old, issue) : issue;
    if (added) result.push(added);
  }
  return result;
}
