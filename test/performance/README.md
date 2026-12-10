# 扫描性能记录

`scripts/bench-repos.mjs` 用同一版 Node 串行运行三个 CLI，一次预热，然后各跑六次，轮换顺序。每次比较退出码与完整发现。可以传本地公开检出，也可以用 `--synthetic` 生成固定的合成仓库。只将公开或合成输入的记录放进仓库。

```sh
node scripts/bench-repos.mjs path/to/base/cli.mjs path/to/previous/cli.mjs dist/cli.mjs --synthetic > run.jsonl
```

每行记录一个场景的原始样本、运行平台、Node 版本、CLI 文件哈希、检出提交和索引条目数。按同一场景比较各批的中位数，保留原始样本以便看出波动。

- `ms` 是整条命令的实际耗时，包含 Node 启动和 Git 子进程。
- `nodePeakRssBytes` 是 Node 进程峰值 RSS。Git 子进程的内存独立于这个数值。
- `peakTempBytesSampled` 是每 40 ms 采样的临时文件逻辑大小之和的最大值。短暂存在的文件可能落在两次采样之间。

GitHub Actions 的 `Record scan performance` 可手动运行，结果以 JSONL 附件留档。本地保留的记录按日期、平台和 Node 主版本命名。

## 2026-12-09 · Windows / Node 24.18.0

原始记录按 npm 0.9.0、npm 0.9.1、本地候选构建排序。三组的发现逐条一致。下表各项为六次采样的中位数，内存和临时文件大小按 MiB 取整。 [原始样本](2026-12-09-win32-node24.jsonl)

| 场景 | 0.9.0 耗时 | 0.9.1 耗时 | 候选耗时 | 0.9.1 → 候选峰值 RSS | 候选临时文件采样峰值 |
|---|---:|---:|---:|---:|---:|
| 9,000 个源文件，全量扫 | 2.024 s | 1.180 s | 1.192 s | 88 → 88 MiB | 0 MiB |
| 8 个约 16 MiB 的源文件 | 0.428 s | 0.379 s | 0.418 s | 308 → 164 MiB | 0 MiB |
| 30,000 个索引条目，只暂存根清单 | 1.137 s | 1.097 s | 1.101 s | 70 → 72 MiB | 2 MiB |
| 暂存一个 64 MiB 的合成文件 | 1.117 s | 1.173 s | 1.114 s | 70 → 69 MiB | 16 MiB |

## 依赖锁文件读取器对照

每个输入用独立的 Node 24.18.0 进程交替跑五次，计时包含加载读取器以及读取文件。独立安装的 npm Arborist 8.0.6 有 158 个包，解包后约 12.7 MiB；pnpm 锁文件读取器 1001.1.35 有 57 个包，约 2.8 MiB。约 804 KB 的公开 pnpm 锁文件，现有选择性读取中位数为 18 ms，完整上游读取为 339 ms。该版本的上游读取器也没有给出样例 v6 独立项目的根 importer。

候选版保留选择性读取，使用 `@pnpm/dependency-path` 识别 registry 路径。用同一份公开 Nuxt 根清单和锁文件测整条 CLI，两个版本的发现和退出码一致，五次中位数为 231 ms 和 221 ms。这个单机样例用于确认没有明显减速。 [原始数据](2026-12-09-lock-readers-win32-node24.json)
