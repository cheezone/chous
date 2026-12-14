# chous 的规则

[宣言](manifesto.zh.md)说 chous 主张什么，这份文档说它具体查什么、凭什么。这里的数值和名单会调整，宣言不变。chous 对具体软件知道的那一点（停止维护时间表、废弃、语言命名规定）见 [chous 知道什么](facts.zh.md)，由注册表生成。

## 依赖查到哪一步

依赖的作者宣布废弃、某个实际使用的版本已经过官方支持期，都属于「现代」。只有更新版本可用，仍需查明旧版本的维护状态。目前 chous 能从 npm 和 pnpm 锁文件读到直接依赖的废弃声明，也能核对已收录框架的维护期。Maven POM 的依赖尚未覆盖。遇到有官方依据的 Java 个案，可以附上依赖坐标、生效版本和公告，给 chous [提 Issue](https://github.com/cheezone/chous/issues/new) 或[提交 PR](https://github.com/cheezone/chous/compare)。

工作区的跨大版本检查比较成员清单对同一外部依赖明确声明的主版本。`*` 可以接受某个具体版本，`catalog:` 引用集中声明的范围。子包写 `*`、根目录用 override 统一版本，两处可以完全一致。判断实际解析了几个主版本，要看相应工作区成员在锁文件中的记录。

`latest`、`next` 等 npm 标签可以改指向。chous 用与当前声明一致的锁文件记录判断已解析的版本。废弃报告引用匹配记录中的原文。单独扫描一个项目时，chous 使用该项目的锁文件。扫描工作区成员时，也可以使用所属工作区的锁文件。

## 立场值

源文件过长或目录平铺太多文件，会进入「待审视」。根目录文档和单个大文件另有明确的臭味规则，见下表。这些数是 chous 的立场，取在 88 个真实仓库（`test/corpus.json`）分布的尾部。

| 检测 | 立场值 |
|---|---|
| 源文件 | 超过 1000 行，或超过 100 KiB |
| 一个目录平铺的源文件 | 超过 50 个 |
| 根目录的文件 | 超过 30 个 |
| 根目录的文档（README、LICENSE 这类有位置约定的除外） | 超过 3 份（这一条是臭味） |
| agent 指令文件（AGENTS.md、CLAUDE.md、GEMINI.md、Copilot 指令） | 超过 300 行 |
| 互为副本的目录 | 相对路径相同的文件至少 10 个一模一样，且占两边共有文件的一半以上；只报最外层；互相复制的目录合成一组，但合起来的整组也必须达标，否则分开报；常见文件名只在找候选时跳过，统计时照算；其中的文件不再算进「内容完全相同的文件」 |
| 内容完全相同的文件 | 4 KiB 以上；agent 指令文件不论大小 |
| 单个文件 | 50 MiB 以上（臭味） |

源文件体积和目录文件数参考固定版本的 GitHub Linguist，采用编程语言和标记语言的后缀。与数据或文档重名的后缀只保留 chous 已在统计的，Notebook 容器不计，支持 `.html.erb` 这类复合后缀。体积检查读到二进制 `.pb` 文件时，会把它从源文件统计中剔除。

JSON 输出（`chous --json`）给出每条结果背后的完整事实：所有长文件、平铺目录、互为副本的目录（包括不一致的文件，以及已命中目录组里内容相同但相对路径不同的文件）、重复文件组、根目录文档、被忽略却仍被提交的文件，不截断。人看的报告只列前几项。

不同路径的副本只在已命中的目录组内补查，每个仓库最多比较 128 个候选文件。剩余预算不足以比较整组时，该组只给出同路径结果。

## chous 怎样确认事实

- 停止维护的日期只收官方数据里写着的版本。表里没有的版本不报，也从不推断日期。
- 版本只取实际运行的环境：`.nvmrc`、`.node-version`、`.python-version`、`.ruby-version`、`.go-version`、`.tool-versions`、`global.json` 中的完整 SDK 版本（除允许跨大版本滚动的 `rollForward` 外）、项目里任何一个 Dockerfile 的 `FROM`（经过任何镜像仓库，用第一个 `FROM` 之前声明的全局 `ARG` 展开）、GitHub workflow 任务安装的版本或运行它的容器、dev container 的镜像和 features、`volta.node`、框架依赖。框架的声明跨多个大版本时，按与此声明一致的 npm 或 pnpm 锁文件确定版本。CI 矩阵测试的是兼容承诺，和 `engines` 一样，不读。Node 的代号（`lts/gallium`）按官方时间表换算成版本。`engines.node` 是兼容承诺，不是运行环境；只有它声明的范围全部已停止维护时才报，例如 `^16`。
- 文件的身份靠内容确认，不靠名字：`.DS_Store` 开头的 `Bud1`、Android 写进 `local.properties` 的「绝不能提交」、安装包和可执行文件的文件头、构建工具写下的标记文件。
- 子模块按路径匹配。HyDE 曾跟踪 `Configs/.config/zsh/ohmyzsh` 却缺少根 `.gitmodules`。Rust 的 `src/doc/book` 有对应声明，即使尚未初始化也符合规则。[HyDE 违例提交](https://github.com/HyDE-Project/HyDE/tree/b074852a5ccb909fb6b35bc7141dc7935270a1ee) · [Rust 的声明](https://github.com/rust-lang/rust/blob/c3f937f30ad170aa6dcb77413cde9c3fa71fda80/.gitmodules)
- AWS MCP 的 Memory 指南曾把嵌套的冲突块返回给使用者。Deno 的锁文件测试也有完整冲突块，作为测试输入保留。这两种情况都进入待审视。[AWS MCP 固定提交中的指南](https://github.com/awslabs/mcp/blob/253b675b6e565abf0e1f45f1b7244d1b03baa505/src/amazon-bedrock-agentcore-mcp-server/awslabs/amazon_bedrock_agentcore_mcp_server/tools/memory/guide.py#L45) · [Deno 的锁文件测试](https://github.com/denoland/deno/blob/d8c551b5a5b46d8ec3892a91d0364cfcbca2c681/libs/lockfile/lib.rs#L1471)
- Hadoop 3.4.0 有 14 条仓库相对路径达到长路径阈值，其中一条 `package-info.java` 的路径就有 275 个 UTF-16 码元。同一仓库的根 `pom.xml` 在任何检出位置都只计 7 个码元。[Hadoop 的固定提交](https://github.com/apache/hadoop/tree/bd8b77f398f626bb7791783192ee7a5dfaeec760)
- 一个工作区的两个成员声明同一个包名，就是同一个东西有两个地址。defai-digital/ax-code 在 [668ac5f](https://github.com/defai-digital/ax-code/tree/668ac5f89f14ac9706218d0ea126642619079912) 让 `packages/ax-code` 和 `packages/integration-vscode` 都叫 `ax-code`，`vsce package` 报「must not have multiple workspaces with the same name」而失败；[修复提交](https://github.com/defai-digital/ax-code/commit/f2fa6aa9501853c8bd3a6bff0ed6010d25bd6bd3) 把扩展包改名为 `ax-code-vscode`。[Issue #194](https://github.com/defai-digital/ax-code/issues/194)
- 引用别人的话，原话和它的工具放在一起（`src/facts/tools/`），只在收录时核对一次：官方文档改个措辞不是新闻。停止维护的日期由程序从官方数据写入，每周比对一次。

## 哪些检查没有收录

- **符号链接的目标暂时不存在。** 干净克隆后，有些目标会在安装或构建时创建。Cal.com 的 `packages/prisma/.env` 指向 `../../.env`，安装步骤要求开发者从 `.env.example` 创建根目录的 `.env`。 [Cal.com 安装步骤](https://raw.githubusercontent.com/calcom/cal.com/ae027bb70e694e2d2c44569f398d6cbcee0389b1/README.md)
- **Git 跟踪的符号链接使用绝对路径。** 这条仍是候选。AgentBridge 曾把 `target` 指向一台机器的 `/Volumes/ExtremePro/...`，导致其他机器构建失败。绝对路径写在 Git 里，检查时无需访问目标。 [AgentBridge 提交](https://github.com/agntcy/agentbridge/commit/51072a3900a84d109e0e87055a613c6fd92c4335.patch) · [构建失败报告](https://github.com/agntcy/agentbridge/issues/113)
- **把完整的合并冲突标记块判为臭味。** 测试和文档也会有完整的标记块，所以当前规则只列为待审视。
- **靠名字猜文件用途。** 已删除仅凭名称判断备份、工作日志、一次性脚本和 `*.log` 残留的检查，也删除了按单复数或同义词判断目录重复的检查。
- **同一件事用了几个工具。** 已删除这项检查。项目可以自己决定需要哪些工具。
- **特定 AI 工具的指令格式和上限。** 已删除这些检查。指令文件仍会参与通用的行数和重复检查。

## 作用域

不检查的只有两类，名字都由放它们进来的工具规定：npm 的 `node_modules/`；`vendor/`（Go 规定的目录名，GitHub Linguist 的 vendor.yml 也认 `vendors?/`）；Go 的 `testdata/`（"The go tool will ignore a directory named "testdata""）；Jest、Vitest 写的 `__snapshots__/`；Linguist 认定的测试夹具 `tests/fixtures/`、`specs/fixtures/`。其他名字，chous 不猜，由仓库自己在 `.gitattributes` 里用 GitHub 的写法声明：`测试数据/** linguist-vendored`、`upstream/** linguist-vendored`，`linguist-generated` 同样生效，`-linguist-vendored` 把路径要回来。`tests/`、`examples/`、`playground/` 是你自己的代码，照常检查。

未提交的文件按 git 的眼光看：`.gitignore`、`.git/info/exclude` 和全局忽略文件（`core.excludesFile`，默认 `~/.config/git/ignore`）藏起来的，`git status` 不显示，chous 也不看。后两者只属于这台机器，所以只藏未跟踪的文件；「被忽略却仍被提交」只认仓库自己的 `.gitignore`。在一个本身不是仓库、但下面有几个仓库的文件夹里运行，chous 逐个按仓库检查，合成一份报告，路径前面带上仓库目录。

`--changed` 比较工作树与共同祖先，`--changed=<ref>` 直接与指定提交比较，`--staged` 比较暂存区与 HEAD（首次提交前为空）。两边都按本次运行的日期和规则检查受影响的范围，只报告新增的臭味和待审视项。比较时按规则、仓库相对路径和具体对象区分问题。同一路径从 Node 16 换成另一个已停止维护的版本线会重新报告。长文件等清单只列新增项，重名冲突等需要对照的结果会保留相关路径。

## 每条规则知道什么、主张什么

| 规则 | chous 知道的事实 | chous 的主张 | 品味 | 结果 |
|---|---|---|---|---|
| 停止维护的运行时、框架 | 实际运行的版本，以及官方数据里的停止维护日期；官方只说「不再支持」、没给日期的（Angular），照原话报 | 停止维护的就是臭的 | 现代 | 臭味 |
| `engines.node` 只允许已停止维护的版本 | 声明的范围，以及其中每个版本的停止维护日期 | 不要只承诺支持已经死掉的版本 | 现代 | 臭味 |
| 作者宣布废弃、称为遗留的依赖 | 依赖名，以及作者的公开原话：npm 的 deprecated 字段（安装时由 pnpm、npm 原样记进 lockfile，chous 直接读，只报 package.json 里直接写的依赖）、README、安全公告 | 不在废弃的东西上继续建造 | 现代 | 臭味 |
| 工具宣布废弃的清单字段（Cargo 的 `authors`） | 字段，以及工具文档的原话 | 换成工具推荐的写法 | 现代 | 臭味 |
| 只差大小写或 Unicode 写法的名字 | 两个名字同时存在 | 一个东西一个名字 | 秩序 | 臭味 |
| 同一工作区的两个成员用了同一个包名 | 工作区成员清单里至少有两份 `package.json` 的 `name` 完全相同 | 一个东西一个名字 | 秩序 | 臭味 |
| Windows 上无法检出的名字 | 微软文档列出的保留设备名（带扩展名也算）、不允许的字符、以空格或句点结尾 | 仓库在每个系统上都能检出 | 秩序 | 臭味 |
| 可能需要长路径支持的检出 | 完整仓库扫描时，从 Git 索引读取文件、软链接和子模块路径。从仓库根起算达到 260 个 UTF-16 码元（含分隔符），即使未检出也计入 | Git for Windows 关闭长路径支持时可能检出失败。更短的路径也可能受本机检出目录影响 | 秩序 | 待审视 |
| 缺少路径声明的子模块 | 完整仓库扫描时，Git 索引有模式为 `160000` 的子模块，而同一索引里的根 `.gitmodules` 缺失或没有对应的 `submodule.<name>.path`。声明无法读取或解析时跳过 | 补回子模块声明，或清理残留记录 | 洁净 | 臭味 |
| 完整的合并冲突标记块 | 完整仓库扫描时，在 Git 索引的文本中查找按顺序配对的 Git 默认七字符行首标记 `<<<<<<<`、`=======`、`>>>>>>>`，支持嵌套，沿用外部和生成文件的排除范围 | 核对是否为未解决的冲突、测试输入或示例 | 洁净 | 待审视 |
| 同一目录命名风格混用 | 每个文件名的风格，按语言分开比（不按后缀：`.ts`、`.js`、`.vue` 是同一种语言）；子目录名也比，但只比里面只有 JavaScript/TypeScript 的子目录（Python 包、Rust 模块、Gradle 源集的名字由语言和工具规定）；点开头的目录和 `node_modules` 不比；PascalCase 和单词名不算混用 | 同一目录一种风格 | 秩序 | 臭味 |
| 根目录文档太多 | 根目录有几份没有位置约定的文档 | 根目录是入口 | 秩序 | 臭味 |
| monorepo 里一个依赖跨大版本、嵌套 lockfile、两份不一致的 workspace 列表 | 版本号、文件位置、两份列表的内容 | 同一个事实只说一遍 | 秩序 | 臭味 |
| 同一个项目留了多个包管理器的锁文件 | 同一份 `package.json` 旁边的锁文件 | 一个项目只留一份安装记录 | 秩序 | 臭味 |
| 源文件超过 1000 行或 100 KiB（不计生成的、别人的） | 行数和字节数；长行不跳过 | 是否职责过多由 agent 判断，不机械拆分 | 秩序 | 待审视 |
| 一个目录平铺 50 个以上源文件 | 文件数 | 是否该按职责分组由 agent 判断 | 秩序 | 待审视 |
| 根目录超过 30 个文件 | 文件数 | 根目录是入口 | 秩序 | 待审视 |
| 互为副本的目录 | 相同相对路径的文件有多少一模一样、多少不一致（只看路径和字节） | 是否该共用一份由 agent 判断，先看不一致的文件 | 秩序 | 待审视 |
| 内容完全相同的文件（4 KiB 以上；agent 指令文件不论大小） | 字节完全相同；同一个文件经软链接到达的只算一次 | 只留一份，或说得出为什么要有多份 | 秩序 | 待审视 |
| agent 指令文件（AGENTS.md、CLAUDE.md、GEMINI.md、Copilot 指令）超过 300 行 | 行数 | 只留每次都用得上的 | 秩序 | 待审视 |
| 不符合语言命名规定的名字（文件名、目录名，或文件里声明的包名） | 名字，以及语言风格指南的原话 | 照语言的规定起名 | 约定 | 臭味 |
| 构建产物、缓存、虚拟环境，不管目录叫什么 | 工具写下的标记文件（`CACHEDIR.TAG`、`pyvenv.cfg`、`CMakeCache.txt`、`.tsbuildinfo`），或者有构建脚本 | 不提交构建产物 | 洁净 | 臭味 |
| 提交了包管理器生成的启动脚本 | `node_modules/.bin/` 中被 Git 跟踪且带有生成目标标记的 shell 脚本 | 不提交构建产物 | 洁净 | 臭味 |
| 系统垃圾、崩溃转储（ELF core 文件）、`local.properties` | 文件内容是操作系统或 Android Studio 写的 | 不提交系统垃圾和本机配置 | 洁净 | 臭味 |
| 工具自己说不要提交的文件（`.env*.local`、`.idea/workspace.xml`） | 文件名，以及工具文档里「不要提交」的原话 | 不提交个人和本地的东西 | 洁净 | 臭味 |
| 被 .gitignore 忽略却仍被提交的文件（空的占位文件和目录自己的 .gitignore 除外） | git 索引和 .gitignore 两处说法相反 | 要么取消跟踪，要么用 `!` 写明例外 | 洁净 | 臭味 |
| 50 MiB 以上的文件 | 文件大小 | 这么大的文件不该进入仓库历史，改用 Git LFS 或 Releases（chous 自己的政策，不看平台允许多少） | 洁净 | 臭味 |
| 安装包（`.apk`、`.ipa`、`.msi`、`.deb`、`.dmg`……） | 文件签名确认了格式 | 交给用户的东西属于 Releases | 洁净 | 臭味 |
| 可执行文件和库（`.exe`、`.dll`、`.so`、`.dylib`，以及没有扩展名的 ELF、Mach-O） | 文件头确认了格式 | 本项目构建出来的属于 Releases；构建要读的输入可以留 | 洁净 | 待审视 |
