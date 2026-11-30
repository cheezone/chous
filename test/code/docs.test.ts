import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { catalog, catalogMatches } from "../../scripts/catalog";

describe("the catalogue of what chous knows", () => {
  for (const [lang, file] of [["en", "facts.md"], ["zh", "facts.zh.md"]] as const) {
    it(`docs/${file} matches the registry (pnpm run docs rewrites it)`, () => {
      const actual = readFileSync(resolve(import.meta.dirname, "../../docs", file), "utf8");
      expect(catalogMatches(actual, catalog(lang))).toBe(true);
    });
  }
});

it("accepts every LF/CRLF combination while detecting changes to words, blank lines and the final newline", () => {
  const text = "Rust\n\n语言\nGo\n";
  for (let mask = 0; mask < 16; mask++) {
    let line = 0;
    const checkedOut = text.replace(/\n/g, () => mask & (1 << line++) ? "\r\n" : "\n");
    expect(catalogMatches(checkedOut, text)).toBe(true);
    for (const stale of [text.replace("Rust", "rust"), text.replace("\n\n", "\n"), text.trimEnd()]) {
      expect(catalogMatches(checkedOut, stale)).toBe(false);
    }
  }
});
