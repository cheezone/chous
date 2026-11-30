import { tool } from "../../define";
import { naming, STYLE } from "../../kinds";
import { type ContractFile, nearest } from "../../kit";

/** Where Cargo finds targets of their own: crates, whose names the guidelines call "unclear". */
const TARGETS = /^(src\/bin|tests|examples|benches)\/|^build\.rs$/;

/** Files a crate names with `#[path = "…"]`: the module keeps its own name, whatever the file is called. */
export function rustPathNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/#\[path\s*=\s*"([^"]+)"\]/g)) names.add(match[1]!.split("/").at(-1)!);
  return [...names];
}

type PathReader = () => string[];
type Crate = { sources: PathReader[]; names?: Set<string> };
const projects = new WeakMap<Set<string>, Map<string, Crate>>();

function crateSources(f: ContractFile) {
  const crates = new Map<string, Crate>();
  for (const path of f.all) {
    if (path === "Cargo.toml" || path.endsWith("/Cargo.toml")) crates.set(path.slice(0, -"Cargo.toml".length), { sources: [] });
  }
  for (const path of f.all) {
    if (!path.endsWith(".rs")) continue;
    // A parent and a nested crate can both consult this file. Retain just its declarations.
    let names: string[] | undefined;
    const read = () => names ??= f.rustPathNames?.get(path) ?? rustPathNames(f.read(path));
    crates.get("")?.sources.push(read);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) crates.get(path.slice(0, i + 1))?.sources.push(read);
  }
  projects.set(f.all, crates);
  return crates;
}

function namedByPath(f: ContractFile, crate: string): Set<string> {
  const index = projects.get(f.all) ?? crateSources(f);
  const entry = index.get(crate)!; // nearest() already found its Cargo.toml
  if (!entry.names) {
    const names = new Set<string>();
    for (const read of entry.sources) for (const name of read()) names.add(name);
    entry.names = names;
    entry.sources.length = 0;
  }
  return entry.names;
}

/** The module a file is, by its name: a crate's own file, named as an identifier, not renamed by `#[path]`. */
function moduleName(f: ContractFile): string | undefined {
  const name = f.name.slice(0, -".rs".length);
  // `lib.miri.rs`, `http-client.rs`: not an identifier, so not a module by its own name.
  if (STYLE.snake.test(name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
  const crate = nearest(f, "Cargo.toml");
  if (crate === undefined || TARGETS.test(f.rel.slice(crate.length))) return undefined;
  return namedByPath(f, crate).has(f.name) ? undefined : name;
}

export default tool({
  id: "rust",
  name: "Rust",
  researched: "2026-11",
  facts: [
    naming({
      id: "rustModuleName",
      match: /\.rs$/,
      name: moduleName,
      style: STYLE.snake,
      message: {
        en: "Rust module files not in snake_case ({{count}}, e.g. {{name}}): Rust's API guidelines name modules in snake_case",
        zh: "不是 snake_case 的 Rust 模块文件（{{count}} 个，如 {{name}}）：Rust API 指南规定模块用 snake_case",
      },
      sources: [{ url: "https://rust-lang.github.io/api-guidelines/naming.html", check: "https://raw.githubusercontent.com/rust-lang/api-guidelines/master/src/naming.md", quote: "| Modules | `snake_case` |" }],
      examples: {
        smell: [{ "Cargo.toml": "[package]", "src/userStore.rs": "//! Builds ASTs intended for generated code.\n" }, { "crates/core/Cargo.toml": "[package]", "crates/core/HttpClient.rs": "" }],
        clean: [
          { "Cargo.toml": "[package]", "src/user_store.rs": "", "src/bin/MyTool.rs": "", "tests/MyTest.rs": "", "build.rs": "", "src/lib.miri.rs": "" },
          { "Cargo.toml": "[package]", "lib.rs": '#[path = "MimallocArena.rs"]\nmod mimalloc_arena;\n', "MimallocArena.rs": "" },
          { "Cargo.toml": "[workspace]", "tests/ui/BadName.rs": "", "fuzz/Cargo.toml": "[package]", "fuzz/examples/CheckMany.rs": "" },
        ],
      },
    }),
  ],
});
