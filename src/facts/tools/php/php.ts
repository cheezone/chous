import { tool } from "../../define";
import { htmlText, isoDate } from "../../official";
import versions from "../../data/eol/php";

const MONTHS = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";

export default tool({
  id: "php",
  name: "PHP",
  researched: "2026-12",
  facts: [],
  eol: {
    product: "php",
    label: "PHP",
    source: "https://www.php.net/eol.php",
    data: "https://www.php.net/eol.php",
    // "8.1 31 Dec 2025": branch and end-of-life date in php.net's unsupported branches table.
    parse: (raw) =>
      [...htmlText(raw).matchAll(new RegExp(`\\b(\\d+\\.\\d+)\\s+(\\d{1,2})\\s+(${MONTHS})\\s+(\\d{4})\\b`, "g"))].map((m) => ({
        version: m[1]!,
        date: isoDate(m[3]!, m[2]!, m[4]!),
      })),
    use: {
      en: "Follow PHP's migration guide to move to a supported branch, update the runtime version, and run the test suite on it",
      zh: "按 PHP 迁移指南升级到仍在维护的分支，更新运行环境的版本声明，再用新版本跑测试",
    },
    versions,
    examples: { smell: [{ Dockerfile: "FROM php:8.1-cli\n" }], clean: [{ Dockerfile: "FROM php:8.4-cli\n" }] },
  },
});
