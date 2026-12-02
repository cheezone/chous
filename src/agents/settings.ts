import { readFileSync } from "node:fs";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only a missing file starts empty. An existing configuration must be safe to merge. */
export function readHookSettings(path: string): Record<string, unknown> | undefined {
  try {
    const settings: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isObject(settings) && (settings.hooks === undefined || isObject(settings.hooks))) return settings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  return undefined;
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
