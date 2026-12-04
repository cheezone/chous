import { tool } from "../../define";
import { jsonSchedule } from "../../official";
import versions from "../../data/eol/node";

export default tool({
  id: "node",
  name: "Node.js",
  researched: "2026-11",
  facts: [],
  eol: {
    product: "node",
    label: "Node",
    source: "https://github.com/nodejs/Release/blob/main/schedule.json",
    data: "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",
    // `v18`, not the `v0.12` lines of the old numbering.
    parse: (raw) => jsonSchedule(raw, "end", (name) => /^v([1-9]\d*)$/.exec(name)?.[1], "codename"),
    use: {
      en: "Pick a supported LTS from the Node.js release schedule, update the version above, and rerun CI or tests on it",
      zh: "查 Node.js 发布计划，选一个仍受支持的 LTS，更新上面的版本声明，再用新版本跑 CI 或测试",
    },
    versions,
    examples: { smell: [{ ".nvmrc": "16\n" }, { ".nvmrc": "lts/gallium\n" }, { "docker/api.Dockerfile": "ARG NODE=14\nFROM public.ecr.aws/docker/library/node:${NODE}-alpine\n" }], clean: [{ ".nvmrc": "24\n" }, { ".nvmrc": "lts/*\n" }] },
  },
});
