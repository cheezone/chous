import type { Rule } from "../types";
import { DEPRECATED, depAdvice, depReason } from "./deps";

export type JsProject = {
  /** A package inside a monorepo: the root owns the lockfile. */
  workspacePackage?: boolean;
};

/** Lockfiles: a directory with its own is a project of its own (`frontend/`, `backend/`). */
export const LOCKFILES_BY_MANAGER = [
  ["package-lock.json", "npm-shrinkwrap.json"],
  ["pnpm-lock.yaml"],
  ["yarn.lock"],
  ["bun.lock", "bun.lockb"],
];
export const LOCKFILES = LOCKFILES_BY_MANAGER.flat();

/**
 * A project inside a test directory is a test's input (bun keeps other tools'
 * repos to migrate), not a project of the repository. The directories the test
 * runners themselves read: Node's `**\/test/**`, Jest's `**\/__tests__/**`.
 */
export const IN_TESTS = /(^|\/)(test|__tests__)\//;

/**
 * JavaScript / TypeScript projects (package.json, tsconfig.json or jsconfig.json).
 *
 * Picks no tools. It flags what has rotten: packages their authors ended.
 */
export function js(project: JsProject = {}): Rule[] {
  const source = { taste: "js" };
  const rules: Rule[] = [];
  if (project.workspacePackage) {
    rules.push(
      { kind: "no", names: [...LOCKFILES, "pnpm-workspace.yaml"], reason: "reason.nestedLockfile", value: "order", source },
      { kind: "manifest", field: "packageManager", reason: "reason.nestedPackageManager", value: "order", source },
    );
  } else rules.push({ kind: "lockfiles", value: "order", source });
  rules.push({ kind: "deprecated", value: "modernity", source });
  for (const dep of DEPRECATED) {
    rules.push({ kind: "deps", names: dep.names, use: { t: depAdvice(dep) }, reason: depReason(dep), value: "modernity", source });
  }
  return rules;
}
