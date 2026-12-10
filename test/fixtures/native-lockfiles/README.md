# 包管理器生成的锁文件

这些工作区是独立的测试输入，只用公开的 `bootstrap@3.4.1`。CI 直接读锁文件，无需安装夹具的依赖。更新夹具时，在对应目录用同一版本的包管理器重新生成，保留生成器的输出。

| 目录 | 生成器 | 命令 | 核对对象 |
|---|---|---|---|
| `npm-optional-peer` | npm 11.16.0 | `npm install --package-lock-only --ignore-scripts --legacy-peer-deps --no-audit --no-fund --registry=https://registry.npmjs.org` | 根包的版本不满足成员声明的可选 peer |
| `pnpm-member-catalog` | pnpm 12.10.1 | `pnpm install --lockfile-only --ignore-scripts --registry=https://registry.npmjs.org` | 根 catalog 与成员独立的锁文件 |
| `pnpm-v6-standalone` | pnpm 8.15.9 | `npm exec --yes --package=pnpm@8.15.9 -- pnpm install --lockfile-only --ignore-scripts --registry=https://registry.npmjs.org` | 独立项目的依赖记录位于 v6 锁文件顶层 |
