import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { readText } from "../fsutil";

export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;

const load = createRequire(import.meta.url);

export function pnpmWorkspacePatterns(path: string): string[] | undefined {
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    const manifest = (load("yaml") as typeof import("yaml")).parse(readText(path)) as { packages?: unknown } | null;
    return stringList(manifest?.packages);
  } catch {
    return undefined;
  }
}
