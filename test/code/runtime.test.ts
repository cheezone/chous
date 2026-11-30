import { describe, expect, it } from "vitest";
import { resolveSystemLang } from "../../src/runtime";

const nls = JSON.stringify({
  userLocale: "zh-cn",
  osLocale: "zh-cn",
  resolvedLanguage: "en",
  locale: "zh-cn",
  availableLanguages: {},
});

describe("resolveSystemLang", () => {
  it("ignores Cursor-injected LANG on Windows and uses the Windows locale", () => {
    expect(
      resolveSystemLang({
        platform: "win32",
        env: { LANG: "en_US.UTF-8" },
        intlLocale: "zh-CN",
      }),
    ).toBe("zh");
  });

  it("uses VSCODE_NLS_CONFIG.osLocale on Windows when Intl is unavailable", () => {
    expect(
      resolveSystemLang({
        platform: "win32",
        env: { LANG: "en_US.UTF-8", VSCODE_NLS_CONFIG: nls },
      }),
    ).toBe("zh");
  });

  it("lets LC_ALL override the Windows locale", () => {
    expect(
      resolveSystemLang({
        platform: "win32",
        env: { LC_ALL: "en_US.UTF-8", LANG: "zh_CN.UTF-8" },
        intlLocale: "zh-CN",
      }),
    ).toBe("en");
  });

  it("keeps POSIX LANG ahead of Intl", () => {
    expect(
      resolveSystemLang({
        platform: "linux",
        env: { LANG: "zh_CN.UTF-8" },
        intlLocale: "en-US",
      }),
    ).toBe("zh");
  });

  it("reads VS Code locale on POSIX when LANG is unset", () => {
    expect(
      resolveSystemLang({
        platform: "darwin",
        env: { VSCODE_NLS_CONFIG: nls },
        intlLocale: "en-US",
      }),
    ).toBe("zh");
  });
});

it("reads the system locale only when higher-priority settings have no supported language", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const explicit of [undefined, "fr", "en"] as const) {
      for (const lang of [undefined, "zh"] as const) {
        for (const editor of [undefined, "en"] as const) {
          for (const system of [undefined, "zh"] as const) {
            let reads = 0;
            const actual = resolveSystemLang({
              platform,
              env: { LC_ALL: explicit, LANG: lang, VSCODE_NLS_CONFIG: JSON.stringify({ locale: editor, osLocale: editor }) },
              get intlLocale() { reads++; return system; },
            });
            const override = explicit === "en" ? explicit : undefined;
            const priority = platform === "win32" ? [override, system, editor, lang] : [override, lang, editor, system];
            expect(actual).toBe(priority.find((value) => value !== undefined) ?? "en");
            expect(reads).toBe(Number(!override && (platform === "win32" || (!lang && !editor))));
          }
        }
      }
    }
  }
});
