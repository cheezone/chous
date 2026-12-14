<p align="center">
  <img src="public/logo.png" alt="chous" width="160" height="160" />
</p>

<h1 align="center">chous</h1>

<p align="center">
  <b>Opinionated Taste Linter</b>
</p>

<p align="center">
  <a href="https://github.com/cheezone/chous/actions/workflows/ci.yml"><img src="https://github.com/cheezone/chous/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/chous"><img src="https://img.shields.io/npm/v/chous.svg" alt="npm" /></a>
  <a href="https://www.npmjs.com/package/chous"><img src="https://img.shields.io/node/v/chous.svg" alt="node" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/chous.svg" alt="MIT" /></a>
</p>

<p align="center">
  <a href="https://cheez.tech">Cheez Lin</a>
  ·
  <a href="./README.zh.md">中文</a>
</p>

---

## chous

_/tʃoʊs/_

Chous is an opinionated taste checker: **it works, it still stinks.** It checks whether a repository is clean, orderly, and built on things that have not rotted. Chous can tell when Git still tracks an ignored file. To find out whether anyone still uses a script left over from a migration, an agent needs to read its callers.

There is no config, no preset and no plugin. The taste is the tool, like `gofmt`. The whole stance is in [the manifesto](docs/manifesto.md).

\* *chous* comes from Chinese「抽丝」(chōu sī): to draw out silk threads, to untangle.

```bash
npx chous manifesto       # read what chous, specialist tools and the agent each check
npx chous                 # run in the project root for automated findings
npx chous scan ../repos   # choose a directory from elsewhere, same checks, one combined report
```

### Output

```
Modernity 3

  × Node 16 reached end of life on 2023-09-11
   ╰─[.nvmrc]
  help: Pick a supported LTS from the Node.js release schedule, update the version above, and
        rerun CI or tests on it

  × request 2.88.2, marked deprecated in the lockfile
    “request has been deprecated, see https://github.com/request/request/issues/3142”
   ╰─[package.json]

  × Vue 2 reached end of life on 2023-12-31
   ╰─[package.json]
  help: Use the Vue 3 migration guide to update Vue and the affected components, then build and
        test the app

Order 3

  × 4 docs at the root besides README, LICENSE and the like
    the root is an entrance
   ╭─[ARCHITECTURE.md]
   ├─[DEPLOYMENT.md]
   ├─[FIXES_SUMMARY.md]
   ╰─[IMPLEMENTATION_COMPLETE.md]
  help: keep at most 3, move the rest into docs/

  × same name as README.md except for case
    macOS and Windows keep only one of them on checkout
   ╰─[Readme.md]
  help: compare the contents first. If both are needed, give them distinct names and update
        their references

  × mixed naming styles
    camelCase ×1 + kebab-case ×1 (asyncData.ts, lazy-hydration.ts)
   ╰─[src/composables/]
  help: choose one of the styles above, rename the outliers, and update their references

Cleanliness 2

  × OS junk
   ╰─[.DS_Store]
  help: delete it and gitignore it

  × committed although .gitignore ignores it
   ╰─[dist/]  3 files
  help: untrack it with `git rm --cached`, or unignore it with a `!` pattern

To review 2  chous knows the fact, not the purpose. You or your agent decide.

  ⚠ 2 source files over 1000 lines or 100 KiB
   ╭─[src/api.ts]    6763 lines · 132 KiB
   ╰─[src/board.ts]  1840 lines · 36 KiB
  help: check whether each file combines responsibilities that can be maintained separately.
        Keep files with one job intact

  ⚠ a compiled executable or library
   ╰─[bin/server]
  help: if this project builds it, put it in releases; if a build reads it, keep it

Smells: 8 · to review: 2
Taste only: correctness, security and tests are not checked.
Read `chous manifesto` for the agent's review and `chous rules` for automated checks. Add `--json` to this command for all findings.
```

### With an agent

For a review of an old project, give the agent this prompt.

```text
Read npx chous manifesto, then run npx chous --json in the project root.
Inspect each review item. Also read source, docs and callers beyond the list. Give a path and evidence for each judgment.
Use the project's specialist tools for code and config diagnostics. Send judgments about purpose to the project maintainer.
If chous seems to have missed something, read npx chous rules. Identify the check that missed the evidence or the manifest format it cannot read yet.
Before proposing a new rule, find a real project that violates it. Give the project, full Git commit hash, path and a way to verify the violation. Include a real example that should pass.
```

Report missed findings, false positives and coverage gaps to chous. [Open an issue](https://github.com/cheezone/chous/issues/new) · [Submit a PR](https://github.com/cheezone/chous/compare)

If you installed chous agent hooks in an older version, remove the chous entries from `.claude/settings.json` or `.cursor/hooks.json`.

For day-to-day cleanup, give the agent this prompt.


  ```text
  Run `npx chous manifesto` and read the taste it describes. Then run `npx chous --json` and clean up the repository:
  fix every smell, and for each item to review, look at it, decide whether it stays, and say why.
  Do not split files mechanically. Run `npx chous` again at the end.
  ```

`--json` holds every fact in full (`details`: every long file, flat directory, set of copies); the report above shows the first few.

### Two kinds of finding

- **Smell**: a fact chous is sure of that goes against its taste. Nothing to decide. Grouped by the four tastes: modernity, order, convention, cleanliness.
- **To review**: the fact is certain, its meaning needs context. An executable: chous knows its format from its header, not whether a build made it or reads it. You or your agent decide.

There are no errors, warnings or hints, and no score. Smells make chous exit non-zero; things to review never do. A wrong fact is a false positive; a different taste is not.

### What it checks

| Taste | Smell | To review |
| --- | --- | --- |
| Modernity | Runtimes and frameworks past their published end of life (from that day, no grace period; `engines.node` only when every version it allows has ended); dependencies deprecated or called legacy by their authors (npm's own words, read from the lockfile); a manifest field its tool deprecated | |
| Order | Names that differ only in case or Unicode form; mixed naming styles in one directory; too many docs at the root; major-version drift, nested lockfiles, duplicate package names and workspace lists that disagree in a monorepo | Source files over 1000 lines or 100 KiB; directories with more than 50 source files laid out flat; more than 30 files at the root; files with identical content; agent instructions over 300 lines |
| Convention | Names that break a language's naming rules (Python, Go, Rust, Dart, Kotlin, Elixir, PHP's PSR-4) | |
| Cleanliness | Build output (known by the markers its tools write); OS junk and `local.properties` (known by their content); files their own tools say not to commit (`.env*.local`, `.idea/workspace.xml`); files committed although .gitignore ignores them; files of 50 MiB and more; installers (known by their signature) | Executables and libraries |

What each check looks at, its numbers and its evidence: [chous's rules](docs/rules.md). The few named tools it knows: [what chous knows](docs/facts.md), generated from the registry.

Nothing missing is reported (no tests, no CI, no license); long source files and crowded directories prompt review; neither correctness nor security is checked; and the words in a name are never read: `FIXES_SUMMARY.md` or `index.ts.bak` is for your agent to judge. Other people's code and test data are skipped under the names their tools define (`node_modules/`, `vendor/`, `testdata/`, `__snapshots__/`, `tests/fixtures/`) or wherever `.gitattributes` says `linguist-vendored` or `linguist-generated`, in any language; `tests/` and `examples/` are your own code and are checked.

Every reason that rests on someone else's word links to it: `--verbose` shows the source under each finding, `--json` gives them as data. A weekly job checks end-of-life dates against their makers' data. `pnpm run corpus` checks [the recorded claims](test/corpus.claims.txt) against 90 full checkouts and two repositories pinned for their Git index.

The little chous knows about named software (end-of-life schedules, deprecations, a language's naming rules) lives in [`src/facts/tools/`](src/facts/tools/). It stays little on purpose: a tool's config fields, read order and version-specific behaviour change, and the tool diagnoses them itself.

### Commands

```bash
npx chous                 # check the current directory
npx chous src/a.ts src/b.ts # scope the scan by explicit file paths
npx chous --json          # every finding as data, for agents
npx chous manifesto       # print the manifesto, for an agent to read before reviewing the repo
npx chous rules           # show this version's automated checks, thresholds and evidence
npx chous scan .          # find git repos below a directory and lint each
npx chous --changed       # new findings since the merge base, including uncommitted changes
npx chous --changed=HEAD  # new findings in the working tree since HEAD
npx chous --staged        # new findings in the Git index since HEAD
```

`--changed` uses the first available merge base with `origin/HEAD`, `main`, or `master`, in that order. `--changed=<ref>` uses the named local ref or commit directly. Both check the working tree, including visible untracked files. `--staged` reads only the staged contents and compares against an empty tree before the first commit. The parent's change list skips submodules.

Both modes compare findings in the same affected areas on each side. Bumping a package version alone won't bring back an existing Node end-of-life finding. Fixing one smell and introducing another still reports the new smell and exits with code 1. New review items do not affect the exit code. Plain `chous` and explicit file arguments still include existing findings in scope.

When run from a subdirectory, these modes select changes there and keep root configuration as context. An incomplete scan exits with code 2. If a partial JSON report is available, it contains `incomplete: true` and `scanErrors`.

Output is in English or Chinese (`-l en` / `-l zh`; default follows the system).

## License

[MIT](LICENSE)
