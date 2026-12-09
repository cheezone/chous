import { posix } from "node:path";
import { createRequire } from "node:module";
import type { Class, Engine, Namespace } from "php-parser";
import { tool } from "../../define";
import { byDirectory, custom } from "../../kinds";
import { type ContractFile, nearest, parseJsonc } from "../../kit";

type Mapping = { namespace: string; directory: string };
const read = new WeakMap<Set<string>, Map<string, Mapping[]>>();
function psr4Mappings(f: ContractFile): Mapping[] {
  const root = nearest(f, "composer.json");
  if (root === undefined) return [];
  const byRoot = read.get(f.all) ?? new Map<string, Mapping[]>();
  read.set(f.all, byRoot);
  const known = byRoot.get(root);
  if (known) return known;
  const composer = parseJsonc(f.read(root + "composer.json"));
  const mappings: Mapping[] = [];
  for (const map of [composer?.autoload?.["psr-4"], composer?.["autoload-dev"]?.["psr-4"]]) {
    if (!map || typeof map !== "object" || Array.isArray(map)) continue;
    for (const [namespace, paths] of Object.entries(map)) {
      if (namespace && !namespace.endsWith("\\")) continue;
      for (const path of Array.isArray(paths) ? paths : [paths]) {
        if (typeof path !== "string" || path.includes("\\") || posix.isAbsolute(path)) continue;
        const directory = posix.normalize(root + path).replace(/\/?$/, "/").replace(/^\.\//, "");
        if (!directory.startsWith("../")) mappings.push({ namespace, directory });
      }
    }
  }
  byRoot.set(root, mappings);
  return mappings;
}

const load = createRequire(import.meta.url);
let php: Engine | undefined;

function declaredClasses(text: string): Array<{ namespace: string; name: string }> {
  try {
    php ??= new (load("php-parser") as typeof import("php-parser")).Engine({ parser: { version: "8.4" } });
    const nodes = php.parseCode(text, "").children;
    // A file with top-level expressions can be loaded for its side effects.
    // Its single named class need not be what the autoloader loads.
    if (nodes.some((node) => node.kind === "expressionstatement" || (node.kind === "namespace" &&
      (node as Namespace).children.some((child) => child.kind === "expressionstatement")))) return [];
    return nodes.flatMap((node) => {
      const block = node.kind === "namespace" ? node as Namespace : undefined;
      return (block?.children ?? [node]).flatMap((child) => {
        if (!["class", "interface", "trait", "enum"].includes(child.kind)) return [];
        const identifier = (child as Class).name;
        const name = typeof identifier === "string" ? identifier : identifier?.name;
        return name ? [{ namespace: block?.name ? block.name + "\\" : "", name }] : [];
      });
    });
  } catch {
    return [];
  }
}

export default tool({
  id: "composer",
  name: "Composer (PSR-4)",
  researched: "2026-11",
  facts: [
    custom({
      id: "psr4FileName",
      value: "convention",
      match: /\.php$/,
      groupBy: byDirectory,
      check: (f) => {
        const mappings = psr4Mappings(f).filter(({ directory }) => f.rel.startsWith(directory));
        if (!mappings.length) return undefined;
        const name = f.name.slice(0, -".php".length);
        // `0.2.10.php` cannot hold a PSR-4 class: the name is not a class name.
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
        const declared = declaredClasses(f.text());
        // One class, named otherwise. A file declaring several (a test with its helpers) has none that owns its name.
        const only = declared[0];
        if (declared.length !== 1 || !only || only.name === name) return undefined;
        return mappings.some(({ namespace }) => only.namespace.startsWith(namespace)) ? { name, className: only.name } : undefined;
      },
      message: {
        en: "files named unlike the class they declare ({{count}}, e.g. {{name}}.php declares {{className}}): PSR-4 says the file name matches the class name, case included",
        zh: "文件名和所声明的类名不一致（{{count}} 个，如 {{name}}.php 声明的是 {{className}}）：PSR-4 规定文件名与类名一致，大小写也要一致",
      },
      sources: [
        {
          url: "https://www.php-fig.org/psr/psr-4/",
          check: "https://raw.githubusercontent.com/php-fig/fig-standards/master/accepted/PSR-4-autoloader.md",
          quote: "The file name MUST match the case of the terminating class name.",
        },
      ],
      examples: {
        smell: [
          { "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "app/" } } }), "app/Models/user.php": "<?php\nnamespace App\\Models;\n\nclass User {}\n" },
          { "composer.json": JSON.stringify({ autoload: { "psr-4": { "Acme\\": ["src/", "lib/"] } } }), "lib/HttpClient.php": "<?php\nnamespace Acme;\nfinal class HTTPClient {}\n" },
          { "composer.json": JSON.stringify({ autoload: { "psr-4": { "Piwik\\": "core/" } } }), "core/Categeories.php": "<?php\nnamespace Piwik;\nclass Categories {}\n" },
        ],
        clean: [
          { "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "app/" } } }), "app/Models/User.php": "<?php\nclass User {}\n", "app/helpers.php": "<?php\nfunction helper() {}\n" },
          { "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "app/" } } }), "database/migrations/2024_01_01_create_users.php": "<?php\nreturn new class extends Migration {};\n", "config/app.php": "<?php\nclass Unrelated {}\n" },
          {
            "composer.json": JSON.stringify({ "autoload-dev": { "psr-4": { "Tests\\": "tests/" } } }),
            "tests/DavTest.php": "<?php\nclass FakeClient {}\n\nclass DavTest {}\n",
            "tests/Updates/0.2.10.php": "<?php\nclass Updates_0_2_10 {}\n",
            "tests/ActionTest.php": "<?php\nclass HelperA {}\nclass HelperB {}\n",
          },
        ],
      },
    }),
  ],
});
