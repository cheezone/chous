import { tool } from "../../define";
import { naming, STYLE } from "../../kinds";
import versions from "../../data/eol/go";

/** The declared name; an external test package adds the _test suffix. */
export const goPackageName = (text: string) => /^package\s+(\w+)/m.exec(text)?.[1]?.replace(/_test$/, "") ?? "";

export default tool({
  id: "go",
  name: "Go",
  researched: "2026-12",
  facts: [
    naming({
      id: "goPackageName",
      match: /\.go$/,
      name: (f) => f.goPackageName ?? goPackageName(f.text()),
      style: STYLE.oneWord,
      message: {
        en: "package {{name}}: Go package names are lower case and single words, with no underscores or mixedCaps",
        zh: "package {{name}}：Go 的包名是一个小写单词，不用下划线，也不用驼峰",
      },
      sources: [
        {
          url: "https://go.dev/doc/effective_go#package-names",
          check: "https://raw.githubusercontent.com/golang/website/master/_content/doc/effective_go.html",
          quote: "By convention, packages are given lower case, single-word names; there should be no need for underscores or mixedCaps.",
        },
      ],
      examples: {
        smell: [{ "internal/user_store/store.go": "package user_store\n" }, { "pkg/httputil/client.go": "// Package httpUtil helps.\npackage httpUtil\n" }],
        clean: [{ "internal/store/store.go": "package store\n", "internal/store/store_test.go": "package store_test\n" }, { "cmd/my-tool/main.go": "package main\n" }],
      },
    }),
  ],
  eol: {
    product: "go",
    label: "Go",
    source: "https://go.dev/doc/devel/release#policy",
    data: "https://go.dev/doc/devel/release",
    // Go supports each major release until two newer major releases exist; the N+2 release date ends N.
    parse: (raw) => {
      const releases: Array<{ minor: number; version: string; released: string }> = [];
      const seen = new Set<number>();
      for (const m of raw.matchAll(/<h2[^>]*id="go1(?:\.(\d+)(?:\.0)?)?"[^>]*>go1(?:\.(\d+)(?:\.0)?)?\s*\(released\s+(\d{4}-\d{2}-\d{2})\)<\/h2>/g)) {
        const minor = Number(m[1] ?? m[2] ?? 0);
        if (seen.has(minor)) continue;
        seen.add(minor);
        releases.push({ minor, version: `1.${minor}`, released: m[3]! });
      }
      releases.sort((a, b) => a.minor - b.minor);
      return releases.slice(0, -2).map((line, i) => ({ version: line.version, date: releases[i + 2]!.released }));
    },
    use: {
      en: "Move the runtime to one of the two supported Go releases, update the version declaration, and run the test suite",
      zh: "把运行环境升到仍在维护的最近两个 Go 大版本之一，更新版本声明，再跑一遍测试",
    },
    versions,
    examples: {
      smell: [{ Dockerfile: "FROM golang:1.22-alpine\n" }],
      clean: [{ Dockerfile: "FROM golang:1.27-alpine\n" }, { "go.mod": "module example.com/m\n\ngo 1.22\n" }],
    },
  },
});
