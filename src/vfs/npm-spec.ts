import { createRequire } from "node:module";
import type npa from "npm-package-arg";

const load = createRequire(import.meta.url);

export function npmSpec(name: string, raw: string): ReturnType<typeof npa.resolve> | undefined {
  try {
    return (load("npm-package-arg") as typeof npa).resolve(name, raw);
  } catch {
    return undefined;
  }
}
