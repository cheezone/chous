# chous 知道什么

> 由 `pnpm run docs` 从 `src/facts/` 生成。不要手改：改工具文件，再运行一次。

每一行都是工具、平台或包作者对自己的说法，背后有他们的原话（`chous --verbose` 会显示）。项目违背它时，chous 就报出来。

20 个工具 · 10 条关于文件的事实 · 2 条不该提交的路径 · 12 份停止维护时间表 · 6 条 npm 包。

「真实命中」统计回归语料（`test/corpus.json`：锁定 commit 的真实仓库，每条结论都人工核对过）里的结论。「尚未见到」表示那里还没有仓库违反它：这条事实已对照工具原话和正反例检验，还没有在真实项目里遇到过。

## 工具

### Node.js

调研于 2026-11。

停止维护：Node 的 20 个版本，从 4 到 25；最近一个在 2026-06-01 停止维护。来源：github.com；真实命中：ruvnet/ruflo, facebook/react, Neve77/comandaflow +10

### ESLint

调研于 2026-11。

停止维护：ESLint 的 9 个版本，从 1 到 9；最近一个在 2026-08-06 停止维护。来源：eslint.org；真实命中：facebook/react, ruvnet/ruflo, dennislee928/Carbon_Trading_For_Individuals +24

### .env files

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 洁净 | 不该提交：`**/.env*.local` — 本地环境变量文件，可能含密钥：Vite 和 Next.js 官方都要求把 *.local 加进 .gitignore → 把这条路径加进 .gitignore。如果 Git 已跟踪这个文件，还要取消跟踪 | vite.dev, nextjs.org | 尚未见到 |

### Vue

调研于 2026-11。

停止维护：Vue 的 1 个版本，从 2 到 2；最近一个在 2023-12-31 停止维护。来源：v2.vuejs.org；真实命中：尚未见到

### Nuxt

调研于 2026-11。

停止维护：Nuxt 的 3 个版本，从 1 到 3；最近一个在 2026-07-31 停止维护。来源：nuxt.com；真实命中：尚未见到

### Angular

调研于 2026-11。

停止维护：Angular 2 到 20 官方已不再支持（没有给出日期）。来源：angular.dev；真实命中：Monisha-JR/Task_Management_With_AI

### Electron

调研于 2026-11。

停止维护：Electron 的 41 个版本，从 2 到 42；最近一个在 2026-10-20 停止维护。来源：releases.electronjs.org；真实命中：facebook/react

### Rust

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 不是 snake_case 的 Rust 模块文件（… 个，如 …）：Rust API 指南规定模块用 snake_case | rust-lang.github.io | oven-sh/bun |

### Cargo

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 现代 | … 个 Cargo.toml 在 [package] 里写了 authors：这个字段 Cargo 已废弃 | doc.rust-lang.org | oxc-project/oxc, astral-sh/uv, BurntSushi/ripgrep +3 |

### Python

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 名字带大写字母的 Python 文件（… 个，如 …）：PEP 8 规定模块名全小写 | peps.python.org | abdur75648/Deep-Learning-Specialization-Coursera, zopefoundation/ZODB, wilsonzlin/fastrender |
| 约定 | 包 … 的名字带大写字母：PEP 8 规定包名全小写 | peps.python.org | zopefoundation/ZODB, Ayato-kosaka/nanitabeyo |

停止维护：Python 的 13 个版本，从 2.6 到 3.10；最近一个在 2026-10-01 停止维护。来源：peps.python.org；真实命中：astral-sh/uv, comfyanonymous/ComfyUI, MUKUL-PRASAD-SIGH/AetherSentrix

### Django

调研于 2026-11。

停止维护：Django 的 20 个版本，从 1.3 到 5.1；最近一个在 2026-04-07 停止维护。来源：djangoproject.com；真实命中：尚未见到

### Go

调研于 2026-12。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | package …：Go 的包名是一个小写单词，不用下划线，也不用驼峰 | go.dev | QuantumNous/new-api, ollama/ollama |

停止维护：Go 的 26 个版本，从 1.0 到 1.25；最近一个在 2026-08-19 停止维护。来源：go.dev；真实命中：laravel/framework

### Dart

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 不是 lowercase_with_underscores 的 Dart 文件（… 个，如 …）：Effective Dart 规定源文件这样命名 | dart.dev | TheAlphamerc/flutter_twitter_clone, nisrulz/flutter-examples, CarGuo/gsy_github_app_flutter +1 |
| 约定 | 目录 … 放着 Dart 文件，但不是 lowercase_with_underscores：Effective Dart 规定目录这样命名 | dart.dev | TheAlphamerc/flutter_twitter_clone, nisrulz/flutter-examples |

### Kotlin

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 不是大驼峰的 Kotlin 文件（… 个，如 …）：Kotlin 编码规范要求文件名像 ProcessDeclarations.kt 这样 | kotlinlang.org | ktorio/ktor, longbridge/gpui-component |

### Elixir

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 不是 snake_case 的 Elixir 文件（… 个，如 …）：Elixir 命名约定规定文件名按模块名的 snake_case 来写 | hexdocs.pm | plausible/analytics |

### Ruby

调研于 2026-12。

停止维护：Ruby 的 10 个版本，从 2.1 到 3.2；最近一个在 2026-04-01 停止维护。来源：ruby-lang.org；真实命中：python/pythondotorg

### Composer (PSR-4)

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 约定 | 文件名和所声明的类名不一致（… 个，如 ….php 声明的是 …）：PSR-4 规定文件名与类名一致，大小写也要一致 | php-fig.org | matomo-org/matomo, filamentphp/filament, laravel/framework |

### PHP

调研于 2026-12。

停止维护：PHP 的 20 个版本，从 3.0 到 8.1；最近一个在 2025-12-31 停止维护。来源：php.net；真实命中：matomo-org/matomo, M-ElSibaii/pdtspt

### .NET

调研于 2026-12。

停止维护：.NET 的 12 个版本，从 1.0 到 9.0；最近一个在 2026-11-10 停止维护。来源：dotnet.microsoft.com；真实命中：dotnet-architecture/eShopOnWeb

### JetBrains IDEs

调研于 2026-11。

| 品味 | chous 说 | 来源 | 真实命中 |
|---|---|---|---|
| 洁净 | 不该提交：`**/.idea/workspace.xml` — 个人的 IDE 状态：JetBrains 说 workspace.xml 不应共享，.idea 里其余文件可以提交 → 把这条路径加进 .gitignore。如果 Git 已跟踪这个文件，还要取消跟踪 | jetbrains.com | Beeta-inc/nbheditor.apps.beeta.com |

## npm 包

| 包 | 结论 | 建议 | 原因 |
|---|---|---|---|
| `moment` | 臭味 | 先把日期处理代码迁到 Day.js、date-fns 或 Temporal，再移除 `moment`，并验证日期解析和时区处理 | 维护者称它为处于维护模式的遗留项目。 |
| `babel-polyfill`, `@babel/polyfill` | 臭味 | 找出旧 polyfill 的导入，按 Babel 的迁移说明改用 `core-js/stable`，再用项目支持的运行环境测试 | Babel 自 7.4.0 起宣布废弃，改用 core-js/stable。 |
| `karma` | 臭味 | 选定浏览器测试工具后，迁移 Karma 的测试入口和配置，再跑一遍现有浏览器测试 | 作者已宣布废弃。 |
| `react-scripts` | 臭味 | 先把开发、构建和测试脚本迁到选定的框架或构建工具，确认都能跑通后再移除 `react-scripts` | Create React App 已于 2025 年废弃。 |
| `@vue/cli-service` | 臭味 | 参考 `create-vue` 生成的 Vite 配置迁移开发和构建脚本，跑通构建后移除 `@vue/cli-service` | 作者原话：Vue CLI 已进入维护模式。 |
| `react-test-renderer` | 臭味 | 找出依赖渲染树的测试。React DOM 项目可用 `@testing-library/react` 改写，测试通过后移除 `react-test-renderer` | React 官方已宣布废弃，不再维护。 |
