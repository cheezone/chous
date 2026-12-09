import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readText, READ_LIMIT } from "../fsutil";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only a missing file starts empty. An existing configuration must be safe to merge. */
export function readHookSettings(path: string): Record<string, unknown> | undefined {
  try {
    const parent = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) return undefined;
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return {};
    if (!file.isFile() || file.size > READ_LIMIT) return undefined;
    const settings: unknown = JSON.parse(readText(path));
    if (isObject(settings) && (settings.hooks === undefined || isObject(settings.hooks))) return settings;
  } catch { /* invalid or unreadable settings */ }
  return undefined;
}

/** Write beside the target so an interrupted write leaves existing settings intact. */
export function writeHookSettings(path: string, settings: Record<string, unknown>): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const parent = lstatSync(dir);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!parent.isDirectory() || (file && !file.isFile())) throw new Error("Invalid hook settings path");
  const temporary = mkdtempSync(join(dir, ".chous-"));
  const pending = join(temporary, "settings.json");
  try {
    writeFileSync(pending, JSON.stringify(settings, null, 2) + "\n", { mode: file?.mode ?? 0o666 });
    renameSync(pending, path);
  } finally {
    if (lstatSync(pending, { throwIfNoEntry: false })) unlinkSync(pending);
    rmdirSync(temporary);
  }
}

type Hook = { command?: string };

/** Keep user commands and their options. Only migrate the exact command written by the other runner. */
export function upsertHook<T extends Hook>(hooks: T[], hook: T, previousCommand: string): T[] {
  if (hooks.some((entry) => entry.command === hook.command)) return hooks;
  const previous = hooks.findIndex((entry) => entry.command === previousCommand);
  if (previous < 0) return [...hooks, hook];
  return hooks.map((entry, i) => i === previous ? { ...entry, command: hook.command } : entry);
}

export function hookList(value: unknown): value is Record<string, unknown>[] | undefined {
  return value === undefined || (Array.isArray(value) && value.every(isObject));
}
