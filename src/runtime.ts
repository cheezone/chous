import type { Locale } from "./i18n";

/** The languages chous speaks: exactly the locales in src/locales/. */
type SupportedLang = Locale;

export type SystemLangInput = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Intl.DateTimeFormat().resolvedOptions().locale, when available. */
  intlLocale?: string;
};

function normalizeLocaleTag(input: string): string {
  return input.trim().replace(/_/g, "-");
}

function mapToSupportedLang(localeTag: string): SupportedLang | undefined {
  const tag = normalizeLocaleTag(localeTag).toLowerCase();

  if (tag.startsWith("zh")) return "zh";
  if (tag.startsWith("en")) return "en";
  return undefined;
}

function localeFromPosixValue(value: string | undefined): SupportedLang | undefined {
  if (!value || value.startsWith("{")) return undefined;
  // LANGUAGE can be "es_ES:es:en" — take the first candidate.
  const first = normalizeLocaleTag(value).split(":")[0] ?? value;
  const tag = first.split(".")[0] ?? first;
  return mapToSupportedLang(tag);
}

function localeFromVscodeNls(
  raw: string | undefined,
  field: "osLocale" | "locale",
): SupportedLang | undefined {
  if (!raw?.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(raw) as { osLocale?: unknown; locale?: unknown };
    const value = parsed[field];
    if (typeof value === "string") return mapToSupportedLang(value);
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Pick a UI language.
 *
 * On Windows, `LANG` is not a system setting. Cursor and VS Code write
 * `LANG=en_US.UTF-8` into the integrated terminal from the editor's resolved
 * UI language (`terminal.integrated.detectLocale`, default `auto`). That value
 * stays `en` when the requested language pack is not loaded, even if Windows
 * itself is zh-CN. `Intl` still follows the Windows user locale, so it wins
 * over `LANG`. `LC_ALL` / `LC_MESSAGES` stay explicit overrides. `--lang` is
 * applied by the CLI before this function runs.
 */
export function resolveSystemLang(input: SystemLangInput): SupportedLang {
  const { env } = input;
  const explicit = localeFromPosixValue(env.LC_ALL) ?? localeFromPosixValue(env.LC_MESSAGES);
  if (explicit) return explicit;
  const lang = () => localeFromPosixValue(env.LANG) ?? localeFromPosixValue(env.LANGUAGE);
  const intl = () => mapToSupportedLang(input.intlLocale ?? "");
  const vscode = (field: "locale" | "osLocale") => localeFromVscodeNls(env.VSCODE_NLS_CONFIG, field);
  if (input.platform === "win32") return intl() ?? vscode("osLocale") ?? lang() ?? "en";
  return lang() ?? vscode("locale") ?? vscode("osLocale") ?? intl() ?? "en";
}

export function detectSystemLang(): SupportedLang {
  return resolveSystemLang({
    platform: process.platform,
    env: process.env,
    get intlLocale() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().locale;
      } catch {
        return undefined;
      }
    },
  });
}
