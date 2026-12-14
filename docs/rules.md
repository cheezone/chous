# chous's rules

[The manifesto](manifesto.md) says what chous stands for; this document says what it checks and on what evidence. The numbers and lists here may be adjusted; the manifesto stays. The little chous knows about named software (end-of-life schedules, deprecations, a language's naming rules) is in [what chous knows](facts.md), generated from the registry.

## Dependency coverage

Modernity covers dependencies deprecated by their authors and releases past their published support period. A newer release alone tells you nothing about support for the old one. Today chous reads deprecation notices for direct dependencies from npm and pnpm lockfiles and checks support dates for the frameworks it knows. Maven POM dependencies are a coverage gap. For a Java example, include the artifact coordinates, effective version and official notice. [Open an issue](https://github.com/cheezone/chous/issues/new) · [Submit a PR](https://github.com/cheezone/chous/compare)

The workspace major-version check compares explicit requests for the same external dependency across workspace manifests. A `*` range accepts a specific version, and `catalog:` refers to a shared range. A root override can select one version for all the members that request `*`. To find out how many majors actually resolved, check the lockfile entries for those workspace members.

An npm tag such as `latest` or `next` can move. chous reads the resolved version from a lockfile entry that matches the current declaration. Deprecation findings quote the matching entry. A standalone scan uses the project's own lockfile. Workspace members can also use their workspace root's lockfile.

## The stance

Long source files and crowded directories prompt review. The table also gives the thresholds at which chous reports a smell for root documents or a single large file. These numbers express chous's taste and fall in the tail of the distribution across 88 real repositories (`test/corpus.json`).

| Check | Stance |
|---|---|
| A source file | over 1000 lines, or over 100 KiB |
| Source files laid out flat in one directory | more than 50 |
| Files at the root | more than 30 |
| Docs at the root, besides README, LICENSE and the like | more than 3 (this one is a smell) |
| Agent instructions (AGENTS.md, CLAUDE.md, GEMINI.md, Copilot's) | over 300 lines |
| Directories that copy each other | at least 10 files at the same relative paths byte for byte, and at least half of what both hold; only the outermost pair; directories copied from one another are one set while the whole set still meets this, apart otherwise; common names are skipped only to find candidates, never when counting; their files leave the files with identical content |
| Files with identical content | 4 KiB and up; agent instructions at any size |
| One file | 50 MiB and up (a smell) |

Source sizes and directory counts use a pinned GitHub Linguist catalog of programming and markup extensions. Where an extension is also classified as data or prose, it stays out unless chous already counted it. Notebook containers stay out. Compound extensions such as `.html.erb` count. Binary `.pb` files read for the size check stay out.

`chous --json` gives every fact behind a finding in full: every long file, flat directory, set of directories copying each other (including files that differ and identical files at different relative paths within that set), set of copies, root doc and committed-but-ignored file, untruncated. The human report lists the first few.

The different-path check compares at most 128 candidate files per repository across qualifying directory sets. A set that would exceed the remaining budget keeps its same-path findings.

## How chous makes sure of a fact

- End-of-life dates exist only for the versions the official data lists. A version missing from it is not reported, and no date is ever inferred.
- Versions come from what actually runs: `.nvmrc`, `.node-version`, `.python-version`, `.ruby-version`, `.go-version`, `.tool-versions`, a full SDK version in `global.json` (unless `rollForward` allows rolling across major versions), `FROM` in any Dockerfile of the project (through any registry, using global `ARG` defaults declared before the first `FROM`), the version a GitHub workflow job sets up or the container it runs in, a dev container's image and features, `volta.node`, framework dependencies. For framework ranges that span release lines, chous reads the resolved version from an npm or pnpm lockfile that matches the declaration. A CI matrix tests a promise of compatibility, like `engines`, and is not read. Node codenames (`lts/gallium`) are read through the official schedule. `engines.node` is a promise of compatibility, not a runtime; it is reported only when every version it allows has ended, as with `^16`.
- A file is known by its content, not its name: `Bud1` in a `.DS_Store`, the "must NOT be checked in" Android writes into `local.properties`, the signature at the start of an installer or executable, the marker files a build tool leaves.
- Submodule declarations match by path. HyDE tracked `Configs/.config/zsh/ohmyzsh` without a root `.gitmodules`. Rust declares `src/doc/book`, so it passes even before initialization. [HyDE commit](https://github.com/HyDE-Project/HyDE/tree/b074852a5ccb909fb6b35bc7141dc7935270a1ee) · [Rust declaration](https://github.com/rust-lang/rust/blob/c3f937f30ad170aa6dcb77413cde9c3fa71fda80/.gitmodules)
- The AWS MCP Memory guide returned nested conflict blocks to users. Deno's lockfile tests intentionally include complete blocks as test input. Both surface for review. [AWS MCP guide at the pinned commit](https://github.com/awslabs/mcp/blob/253b675b6e565abf0e1f45f1b7244d1b03baa505/src/amazon-bedrock-agentcore-mcp-server/awslabs/amazon_bedrock_agentcore_mcp_server/tools/memory/guide.py#L45) · [Deno lockfile tests](https://github.com/denoland/deno/blob/d8c551b5a5b46d8ec3892a91d0364cfcbca2c681/libs/lockfile/lib.rs#L1471)
- Hadoop 3.4.0 has 14 repository-relative paths over the long-path threshold, including a 275-unit path to `package-info.java`. The root `pom.xml` measures 7 UTF-16 code units wherever the repository is checked out. [Hadoop commit](https://github.com/apache/hadoop/tree/bd8b77f398f626bb7791783192ee7a5dfaeec760)
- Two members of one workspace declaring the same package name are one package at two addresses. At [668ac5f](https://github.com/defai-digital/ax-code/tree/668ac5f89f14ac9706218d0ea126642619079912), defai-digital/ax-code had `packages/ax-code` and `packages/integration-vscode` both named `ax-code`; `vsce package` failed with "must not have multiple workspaces with the same name". [The fix](https://github.com/defai-digital/ax-code/commit/f2fa6aa9501853c8bd3a6bff0ed6010d25bd6bd3) renamed the extension package to `ax-code-vscode`. [Issue #194](https://github.com/defai-digital/ax-code/issues/194)
- When chous quotes someone, the quote lives with its tool (`src/facts/tools/`) and is checked once, when it is added: a page rewording a sentence is not news. End-of-life dates are written from the makers' data by a program, and compared every week.

## Checks chous left out

- **A symlink target is currently missing.** Some targets get created during setup or build. Cal.com's `packages/prisma/.env` points to `../../.env`, and its setup instructions tell developers to create the root `.env` from `.env.example`. [Cal.com setup instructions](https://raw.githubusercontent.com/calcom/cal.com/ae027bb70e694e2d2c44569f398d6cbcee0389b1/README.md)
- **A Git-tracked symlink uses an absolute target.** This is still a candidate. AgentBridge once pointed `target` at `/Volumes/ExtremePro/...` on one machine, breaking builds elsewhere. The absolute path is recorded in Git and can be checked without following the link. [AgentBridge commit](https://github.com/agntcy/agentbridge/commit/51072a3900a84d109e0e87055a613c6fd92c4335.patch) · [Build failure report](https://github.com/agntcy/agentbridge/issues/113)
- **Treating complete merge conflict blocks as smells.** Tests and documentation can contain complete blocks. The current rule lists them for review.
- **Guessing a file's purpose from its name.** The checks for backups, work logs, one-off scripts, and leftover `*.log` files based on names alone were removed, along with checks for duplicate directories based on singulars, plurals, or synonyms.
- **Counting tools for the same job.** This check was removed. Projects choose the tools they need.
- **Instruction file formats and limits for specific AI tools.** These checks were removed. Instruction files still count toward the general line-count and duplicate-content checks.

## Scope

Only two kinds of things go unchecked, under the names the tools that put them there define: npm's `node_modules/`; `vendor/` (the name Go requires, and `vendors?/` in GitHub Linguist's vendor.yml); Go's `testdata/` ("The go tool will ignore a directory named "testdata""); the `__snapshots__/` Jest and Vitest write; the test fixtures Linguist knows, `tests/fixtures/` and `specs/fixtures/`. Any other name chous does not guess: the repository declares it in `.gitattributes`, the way GitHub reads it (`upstream/** linguist-vendored`; `linguist-generated` counts too, and `-linguist-vendored` takes a path back). `tests/`, `examples/` and `playground/` are your own code and are checked like the rest.

Untracked files are seen as git sees them: what `.gitignore`, `.git/info/exclude` and the global excludes file (`core.excludesFile`, by default `~/.config/git/ignore`) hide, `git status` does not show, and neither does chous. The last two belong to one machine, so they hide untracked files only; "committed although ignored" reads the repository's own `.gitignore` alone. Run in a folder that is no repository but holds several, chous checks each repository on its own and gives one report, its paths starting with the repository's folder.

`--changed` compares the working tree with the merge base. `--changed=<ref>` uses the specified commit directly. `--staged` compares the index with HEAD, or an empty tree before the first commit. Both sides use the same affected areas, rules and date. Only new smells and review items appear. Chous matches findings by rule, repository-relative path and subject. Replacing Node 16 with another unsupported release line at the same path counts as a new finding. Lists of long files show only new entries. Conflicts such as duplicate package names retain the paths needed to explain them.

## What each rule knows, and what it claims

| Rule | What chous knows | What chous claims | Taste | Finding |
|---|---|---|---|---|
| Runtimes and frameworks past end of life | The version that runs, and the end-of-life date in its makers' data; where they say only "no longer supported" (Angular), chous says just that | Past end of life stinks | Modernity | Smell |
| `engines.node` that allows only ended versions | The declared range, and each of its versions' end-of-life date | Promise nothing only to the dead | Modernity | Smell |
| Dependencies deprecated or called legacy by their authors | The name, and the authors' public words: npm's deprecated field (copied into the lockfile by pnpm and npm at install time; chous reads it there, for the dependencies package.json names), the README, a security advisory | Build nothing on what is dead | Modernity | Smell |
| A manifest field its tool deprecated (Cargo's `authors`) | The field, and the tool's own words | Use what the tool recommends | Modernity | Smell |
| Names that differ only in case or Unicode form | Both names exist | One thing, one name | Order | Smell |
| Two members of one workspace declare the same package name | At least two `package.json` in the workspace's member list have the same `name` | One thing, one name | Order | Smell |
| Names Windows cannot check out | The reserved device names Microsoft lists (with an extension too), the characters it does not allow, a name ending in a space or a period | A repository checks out on every system | Order | Smell |
| Checkout paths that can require long-path support | A full repository scan reads file, symlink and submodule paths from the Git index, even before checkout. The repository-relative path reaches 260 UTF-16 code units, including separators | Git for Windows can fail to check it out with long paths disabled. Shorter paths can also hit the limit depending on the checkout directory | Order | Review |
| Submodule without a path declaration | In a full repository scan, the Git index contains a mode `160000` entry and its root `.gitmodules` is absent or has no corresponding `submodule.<name>.path`. An unreadable or unparseable declaration is skipped | Restore the declaration or remove the stale gitlink | Cleanliness | Smell |
| Complete merge conflict marker block | A full repository scan checks indexed text for Git's default seven-character markers `<<<<<<<`, `=======`, and `>>>>>>>` at the start of lines, in that order, including nested blocks. The usual exclusions for generated and external files apply | Check whether the block is an unresolved conflict, test input, or example | Cleanliness | Review |
| Naming styles mixed in one directory | The style of each file name, compared within one language, not one extension (`.ts`, `.js` and `.vue` are one language); subdirectory names too, but only subdirectories holding JavaScript or TypeScript alone (a Python package, a Rust module or a Gradle source set is named by its language or tool); dot directories and `node_modules` are not compared; PascalCase and one-word names fit any style | One directory, one style | Order | Smell |
| Too many docs at the root | How many docs without a claim to the root sit there | The root is an entrance | Order | Smell |
| In a monorepo: a dependency on several majors, nested lockfiles, workspace lists that disagree | Versions, file locations, the two lists | One fact, said once | Order | Smell |
| Lockfiles for multiple package managers in one project | Lockfiles beside the same `package.json` | One installation record per project | Order | Smell |
| Source files over 1000 lines or 100 KiB (not generated or someone else's) | Lines and bytes; long lines are not skipped | Whether one does too much is the agent's call; never split mechanically | Order | Review |
| A directory with more than 50 source files laid out flat | The count | Whether to group by responsibility is the agent's call | Order | Review |
| More than 30 files at the root | The count | The root is an entrance | Order | Review |
| Directories that copy each other | How many files at the same relative paths are identical, and how many differ (paths and bytes only) | Whether they should be one is for an agent to judge, starting with the files that differ | Order | Review |
| Files with identical content (4 KiB and up; agent instructions at any size) | The same bytes; one file reached through a symlink counts once | Keep one, or have a reason for several | Order | Review |
| Agent instructions (AGENTS.md, CLAUDE.md, GEMINI.md, Copilot's) over 300 lines | The line count | Keep what applies every time | Order | Review |
| Names against a language's naming rules (file and directory names, or a package declared inside) | The name, and the language's style guide | Name things the language's way | Convention | Smell |
| Build output, caches and virtual environments, whatever the directory is called | A marker file its tool writes (`CACHEDIR.TAG`, `pyvenv.cfg`, `CMakeCache.txt`, a `.tsbuildinfo`), or a build script | Build output is not committed | Cleanliness | Smell |
| Committed package-manager command shims | A Git-tracked shell script in `node_modules/.bin/` with a generated target marker | Build output is not committed | Cleanliness | Smell |
| OS junk, core dumps (ELF core files), `local.properties` | The content the OS or Android Studio wrote | No OS junk or machine settings | Cleanliness | Smell |
| Files their own tools say not to commit (`.env*.local`, `.idea/workspace.xml`) | The name, and the tool's "do not commit" | Nothing personal or local | Cleanliness | Smell |
| Files committed although .gitignore ignores them (not empty placeholders, nor a directory's own .gitignore) | The git index and .gitignore say opposite things | Untrack it, or write the exception with `!` | Cleanliness | Smell |
| Files of 50 MiB and more | The size | A file this large does not belong in a repository's history; use Git LFS or releases (chous's policy, whatever a host allows) | Cleanliness | Smell |
| Installers (`.apk`, `.ipa`, `.msi`, `.deb`, `.dmg`, …) | The file's signature confirms the format | What users get belongs in releases | Cleanliness | Smell |
| Executables and libraries (`.exe`, `.dll`, `.so`, `.dylib`, and ELF or Mach-O without an extension) | The file's header confirms the format | Releases if this project builds it; keep it if a build reads it | Cleanliness | Review |
