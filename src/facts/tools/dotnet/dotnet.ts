import { tool } from "../../define";
import versions from "../../data/eol/dotnet";

export default tool({
  id: "dotnet",
  name: ".NET",
  researched: "2026-12",
  facts: [],
  eol: {
    product: "dotnet",
    label: ".NET",
    source: "https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core",
    data: "https://raw.githubusercontent.com/dotnet/core/main/release-notes/releases-index.json",
    parse: (raw) => {
      const data = JSON.parse(raw) as { "releases-index"?: Array<Record<string, unknown>> };
      return (data["releases-index"] ?? []).flatMap((entry) => {
        const version = typeof entry["channel-version"] === "string" ? entry["channel-version"].trim() : "";
        const date = typeof entry["eol-date"] === "string" ? entry["eol-date"].trim() : "";
        if (!/^\d+\.\d+$/.test(version) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
        return [{ version, date }];
      });
    },
    use: {
      en: "Move to a supported .NET release, update the SDK or container image version, and run the test suite on it",
      zh: "升级到仍在维护的 .NET 版本，更新 SDK 或容器镜像版本声明，再用新版本跑测试",
    },
    versions,
    examples: {
      smell: [{ "global.json": JSON.stringify({ sdk: { version: "8.0.202" } }) }, { Dockerfile: "FROM mcr.microsoft.com/dotnet/aspnet:8.0\n" }],
      clean: [{ "global.json": JSON.stringify({ sdk: { version: "8.0.202", rollForward: "major" } }) }, { "global.json": JSON.stringify({ sdk: { version: "10.0.100" } }) }],
    },
  },
});
