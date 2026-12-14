import { createRequire } from "node:module";
import { tool } from "../../define";
import versions from "../../data/eol/ruby";

const load = createRequire(import.meta.url);

export default tool({
  id: "ruby",
  name: "Ruby",
  researched: "2026-12",
  facts: [],
  eol: {
    product: "ruby",
    label: "Ruby",
    source: "https://www.ruby-lang.org/en/downloads/branches/",
    data: "https://raw.githubusercontent.com/ruby/www.ruby-lang.org/master/_data/branches.yml",
    parse: (raw) => {
      const { parse } = load("yaml") as typeof import("yaml");
      const branches = parse(raw, { schema: "failsafe", maxAliasCount: 0 });
      if (!Array.isArray(branches)) return [];
      return branches.flatMap((entry) => {
        const version = typeof entry?.name === "string" ? entry.name.trim() : "";
        const date = typeof entry?.eol_date === "string" ? entry.eol_date.trim() : "";
        if (entry?.status !== "eol" || !/^\d+\.\d+$/.test(version) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
        return [{ version, date }];
      });
    },
    use: {
      en: "Pick a supported Ruby release branch, update the runtime version, and run the test suite on it",
      zh: "选一个仍在维护的 Ruby 分支，更新运行环境的版本声明，再用新版本跑测试",
    },
    versions,
    examples: { smell: [{ ".ruby-version": "3.1.4\n" }], clean: [{ ".ruby-version": "3.4.0\n" }] },
  },
});
