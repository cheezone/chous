import ignore, { type Ignore } from "ignore";

const RUN = /[a-z0-9]+/g;
const WILD = "*?";

/**
 * The words a path must contain, whole, for this pattern to match it or one of
 * its parents: `ignored-12/**\/*.tmp` needs `ignored` and `12` and `tmp`. A
 * word touching a wildcard (`*foo`) may be part of a longer one, so we
 * only index whole words with known boundaries before the first class or escape.
 */
function indexTerms(pattern: string) {
  const raw = pattern.split(/[[\]\\]/, 1)[0]!;
  const prefix = raw.toLowerCase();
  // At a class or an escape, the next character is unknown, like a wildcard.
  const text = raw.length === pattern.length ? prefix : prefix + "*";
  const words: string[] = [];
  for (const m of text.matchAll(RUN)) {
    const before = text[m.index - 1];
    const after = text[m.index + m[0].length];
    if ((before && WILD.includes(before)) || (after && WILD.includes(after))) continue;
    words.push(m[0]);
  }
  // Even a wildcard-adjacent fragment is required as a substring: *.sln* needs ".sln".
  let literal = "";
  for (const term of prefix.match(/[a-z0-9._-]+/g) ?? []) {
    if (term.length > literal.length) literal = term;
  }
  return { words, literal };
}

/**
 * A candidate index for `ignore().add(patterns)`. A naive loop over a
 * .gitignore of 20 000 lines over 20 000 files is 400 million tests. Here each
 * pattern is filed under its rarest word, and a path is tested only against
 * the patterns filed under its own words (and those with none), in their
 * original order — patterns that cannot match a path never change its answer.
 */
export function gitignoreMatcher(patterns: string[], ignorecase = true): { ignores(rel: string): boolean } {
  const lines = patterns.filter((p) => p.trim() && !p.startsWith("#"));
  if (!lines.length) return { ignores: () => false };
  const terms = lines.map(indexTerms);
  const frequency = new Map<string, number>();
  for (const { words } of terms) for (const w of new Set(words)) frequency.set(w, (frequency.get(w) ?? 0) + 1);

  const always: number[] = [];
  const byWord = new Map<string, number[]>();
  terms.forEach(({ words: ws }, i) => {
    if (ws.length === 0) return always.push(i);
    const rarest = ws.reduce((a, b) => (frequency.get(b)! < frequency.get(a)! ? b : a));
    const list = byWord.get(rarest);
    if (list) list.push(i);
    else byWord.set(rarest, [i]);
  });

  // Candidate sets overlap. Reuse the compiled rule when the same pattern occurs in another set.
  const compiled: Ignore[] = [];
  const matchers = new Map<string, Ignore>();
  const answers = new Map<string, boolean>();
  return {
    ignores(rel: string) {
      const known = answers.get(rel);
      if (known !== undefined) return known;
      const folded = rel.toLowerCase();
      const candidates = new Set<number>();
      for (const i of always) if (folded.includes(terms[i]!.literal)) candidates.add(i);
      for (const w of folded.match(RUN) ?? []) {
        for (const i of byWord.get(w) ?? []) if (folded.includes(terms[i]!.literal)) candidates.add(i);
      }
      if (!candidates.size) {
        answers.set(rel, false);
        return false;
      }
      const chosen = [...candidates].sort((a, b) => a - b);
      const key = chosen.join(",");
      let matcher = matchers.get(key);
      if (!matcher) {
        // Adding Ignore instances concatenates their rule arrays. Add strings in bulk for wide sets
        // to avoid repeatedly copying a growing array of rules.
        const rules = chosen.length > 256
          ? chosen.map((i) => lines[i]!)
          : chosen.map((i) => compiled[i] ??= ignore({ ignorecase }).add([lines[i]!]));
        matcher = ignore({ ignorecase }).add(rules);
        matchers.set(key, matcher);
      }
      const answer = matcher.ignores(rel);
      answers.set(rel, answer);
      return answer;
    },
  };
}
