import type { Rule } from "../../types";
import type { RuleValidatorContext } from "./types";
import { checkContracts } from "./contracts";
import { checkDeps, checkDeprecated } from "./deps";
import { checkArtifacts, checkLeftover, checkTwins } from "./hygiene";
import { checkLifecycle } from "./lifecycle";
import { checkLockfiles, checkManifest, checkWorkspace } from "./manifest";
import { checkMeasures } from "./measures";
import { checkNo } from "./no";

export function validate(rule: Rule, context: RuleValidatorContext): void | Promise<void> {
  switch (rule.kind) {
    case "contracts": return checkContracts(rule, context);
    case "deps": return checkDeps(rule, context);
    case "deprecated": return checkDeprecated(rule, context);
    case "artifacts": return checkArtifacts(rule, context);
    case "leftover": return checkLeftover(rule, context);
    case "twins": return checkTwins(rule, context);
    case "lifecycle": return checkLifecycle(rule, context);
    case "manifest": return checkManifest(rule, context);
    case "lockfiles": return checkLockfiles(rule, context);
    case "workspace": return checkWorkspace(rule, context);
    case "measures": return checkMeasures(rule, context);
    case "no": return checkNo(rule, context);
  }
  rule satisfies never;
}
