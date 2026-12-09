/**
 * What a repository declares not its own, in GitHub's words: paths marked
 * `linguist-vendored` or `linguist-generated` in `.gitattributes`. Linguist's
 * docs: "Use the `linguist-vendored` attribute to vendor or un-vendor paths."
 * Any language can name its folders this way (`测试数据/** linguist-vendored`);
 * `-linguist-vendored` takes a path back as the project's own.
 *
 * Git's rules for attribute files: patterns match like .gitignore's, except
 * that a directory pattern does not reach inside it (`path/**` does); later
 * lines win, and a deeper .gitattributes wins over a shallower one.
 */
import picomatch from "picomatch";

type Attribute = { name: string; value: string | boolean | null };
type Rule = { order: number; attributes: Attribute[]; match?: (rel: string) => boolean };
const VENDORED = "linguist-vendored";
const GENERATED = "linguist-generated";

const quoted = /^"((?:[^"\\]|\\(?:[abfnrtv"\\]|[0-3][0-7]{2}))*)"/;
const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\" };

/** Git quotes only the pattern and uses C-style escapes, including octal UTF-8 bytes. */
function parseLine(raw: string): { pattern: string; attributes: Attribute[] } | undefined {
  const line = raw.trimStart();
  if (!line || line.startsWith("#")) return undefined;
  const token = (line.startsWith('"') ? quoted : /^([^ \t]+)/).exec(line);
  if (!token) return undefined;
  let pattern = token[1]!;
  if (line.startsWith('"')) {
    const chunks = pattern.match(/[^\\]+|\\(?:[0-3][0-7]{2}|.)/g) ?? [];
    pattern = Buffer.concat(chunks.map((chunk) => {
      if (!chunk.startsWith("\\")) return Buffer.from(chunk);
      const escaped = chunk.slice(1);
      return escaped.length === 3 ? Buffer.from([parseInt(escaped, 8)]) : Buffer.from(escapes[escaped]!);
    })).toString("utf8");
  }
  const attributes: Attribute[] = [];
  for (const item of line.slice(token[0].length).trim().split(/[ \t]+/)) {
    const attr = /^([-!]?)([\w.][\w.-]*)(?:=(.*))?$/.exec(item);
    if (!attr) continue;
    attributes.push({ name: attr[2]!, value: attr[1] === "-" ? false : attr[1] === "!" ? null : attr[3] ?? true });
  }
  return { pattern, attributes };
}

/** A pattern from the .gitattributes in `base` (`""` or `dir/`), as a matcher for repository paths. */
function compile(pattern: string, base: string): ((rel: string) => boolean) | undefined {
  if (!pattern || pattern.startsWith("!") || pattern.endsWith("/")) return undefined;
  const anchored = pattern.includes("/");
  const glob = anchored ? pattern.replace(/^\//, "") : `**/${pattern}`;
  try {
    // Git has no braces or extglobs: `{a,b}` is literal there, and never expands here.
    // Paths can contain line breaks. picomatch 4.0.7 needs dotAll for globstars.
    const match = picomatch(glob, { flags: "s", dot: true, nobrace: true, noextglob: true });
    return base ? (rel) => rel.startsWith(base) && match(rel.slice(base.length)) : match;
  } catch {
    return undefined;
  }
}

/**
 * Whether the repository declares a path not its own (`true`), its own
 * (`false`), or says nothing. `files` maps each .gitattributes' path,
 * relative to the root, to its text.
 */
export function declaredNotOurs(files: Map<string, string>): (rel: string) => boolean | undefined {
  const macros = new Map<string, Attribute[]>();
  const exact = new Map<string, Rule[]>();
  const globs = new Map<string, Rule[]>();
  let order = 0;
  // Shallow first: a deeper file overrides, as the later lines of one file do.
  const ordered = [...files].sort(([a], [b]) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  const parsed = ordered.map(([path, text]) => [path, text.replace(/^\uFEFF/, "").split(/\r?\n/).flatMap((line) => parseLine(line) ?? [])] as const);
  for (const [path, lines] of parsed) {
    if (path !== ".gitattributes") continue;
    for (const { pattern, attributes } of lines) {
      if (pattern.startsWith("[attr]")) macros.set(pattern.slice(6), attributes);
    }
  }
  // Include macros transitively, even when they were declared after their use.
  const relevant = new Set([VENDORED, GENERATED]);
  const parents = new Map<string, string[]>();
  for (const [name, attrs] of macros) for (const { name: attr } of attrs) {
    const list = parents.get(attr);
    if (list) list.push(name);
    else parents.set(attr, [name]);
  }
  for (const attr of relevant) for (const macro of parents.get(attr) ?? []) relevant.add(macro);

  for (const [path, lines] of parsed) {
    const base = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
    for (const { pattern, attributes } of lines) {
      if (!pattern || pattern.startsWith("!") || pattern.endsWith("/") || pattern.startsWith("[attr]")) continue;
      const filtered = attributes.filter(({ name }) => relevant.has(name));
      if (!filtered.length) continue;
      const literal = !/[*?[\\]/.test(pattern);
      const anchored = pattern.replace(/^\//, "");
      // An anchored glob with literal leading directories can only match inside them.
      const prefix = /^[^*?[\\/]+(?:\/[^*?[\\/]+)*\//.exec(anchored)?.[0] ?? "";
      const key = literal ? (pattern.includes("/") ? base + anchored : `${base}\0${pattern}`) : base + prefix;
      const match = literal ? undefined : compile(pattern, base);
      if (!literal && !match) continue;
      const index = literal ? exact : globs;
      const rule = { order: order++, attributes: filtered, match };
      const list = index.get(key);
      if (list) list.push(rule);
      else index.set(key, [rule]);
    }
  }
  if (!order) return () => undefined;

  return (rel) => {
    const matches = [...exact.get(rel) ?? []];
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    let end = 0;
    do {
      const base = rel.slice(0, end);
      for (const rule of exact.get(`${base}\0${name}`) ?? []) matches.push(rule);
      for (const rule of globs.get(base) ?? []) if (rule.match!(rel)) matches.push(rule);
      end = rel.indexOf("/", end) + 1;
    } while (end);
    const values = new Map<string, Attribute["value"]>();
    matches.sort((a, b) => b.order - a.order);
    for (const { attributes } of matches) {
      const pending = [...attributes];
      while (pending.length) {
        const { name, value } = pending.pop()!;
        if (values.has(name) || !relevant.has(name)) continue;
        values.set(name, value);
        if (value === true) for (const attr of macros.get(name) ?? []) pending.push(attr);
      }
      if (values.has(VENDORED) && values.has(GENERATED)) break;
    }
    const valuesOf = [values.get(VENDORED), values.get(GENERATED)];
    if (valuesOf.includes(true) || valuesOf.includes("true")) return true;
    if (valuesOf.includes(false) || valuesOf.includes("false")) return false;
    return undefined;
  };
}
