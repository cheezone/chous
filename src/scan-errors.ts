import { AsyncLocalStorage } from "node:async_hooks";

type ScanError = { path: string; detail: string };
const errors = new AsyncLocalStorage<Map<string, ScanError>>();

export async function captureScanErrors<T>(scan: () => Promise<T>) {
  const found = new Map<string, ScanError>();
  const result = await errors.run(found, scan);
  return { result, scanErrors: [...found.values()] };
}

export function noteScanError(path: string, error: unknown): void {
  const found = errors.getStore();
  if (!found) return;
  const detail = error instanceof Error ? error.message : String(error);
  found.set(path + "\0" + detail, { path, detail });
}

export function noteReadError(path: string, error: unknown): void {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code !== "ENOENT" && code !== "ENOTDIR") noteScanError(path, error);
}
