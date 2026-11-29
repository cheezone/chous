import { absentIn } from "../facts";
import type { Rule } from "../types";

/** Every repository. The root counts files and checks workflows on behalf of its packages. */
export function base(opts: { workspacePackage?: boolean } = {}): Rule[] {
  const source = { taste: "base" };
  const root = !opts.workspacePackage;
  const rules: Rule[] = [
    { kind: "lifecycle", value: "modernity", ...(root ? { workflows: true } : {}), source },
    { kind: "artifacts", value: "cleanliness", source },
    { kind: "leftover", value: "cleanliness", rootDocs: root, source },
  ];
  if (root) rules.push({ kind: "measures", value: "order", source });
  rules.push(
    { kind: "twins", value: "order", source },
    { kind: "contracts", value: "convention", source },
    { kind: "no", names: [".chous", ".chousignore"], reason: "reason.chousConfig", value: "cleanliness", source },
  );
  for (const fact of absentIn("base")) {
    rules.push({ kind: "no", names: [...fact.names], reason: `reason.${fact.id}`, value: fact.value, source });
  }
  return rules;
}
