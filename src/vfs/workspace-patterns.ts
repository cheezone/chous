import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { readText } from "../fsutil";

export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;

const load = createRequire(import.meta.url);

function readWorkspace(path: string): Record<string, unknown> | undefined {
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    const manifest: unknown = (load("yaml") as typeof import("yaml")).parse(readText(path), { maxAliasCount: 32 });
    return manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

export function pnpmWorkspacePatterns(path: string): string[] | undefined {
  return stringList(readWorkspace(path)?.packages);
}

export function pnpmCatalogs(path: string): (catalog: string, name: string) => unknown {
  const workspace = readWorkspace(path);
  const get = (object: unknown, key: string): unknown => object && typeof object === "object" && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key] : undefined;
  return (catalog, name) => get(get(workspace?.catalogs, catalog), name)
    ?? (catalog === "default" ? get(workspace?.catalog, name) : undefined);
}
