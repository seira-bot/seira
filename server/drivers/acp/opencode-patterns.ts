// The permission rules of OpenCode. In a pattern `*` is any text and `?` any one character, a pattern that ends in " *" also
// matches without that end, and the last rule that matches wins (1.18.35, 1.19.6, 2.2.5 to 2.6.7).

export interface Rule { action: string; resource: string; effect: string }

const EFFECTS = ["allow", "ask", "deny"];
export const isRule = (value: unknown): value is Rule => {
  const rule = value as Partial<Rule> | null | undefined;
  return typeof rule === "object" && typeof rule?.action === "string" && typeof rule.resource === "string" && EFFECTS.includes(rule.effect!);
};
const stricter = (one: string, other: string): string => EFFECTS.indexOf(one) > EFFECTS.indexOf(other) ? one : other;

/** A pattern as patterns that have no special end. */
const plain = (pattern: string): string[] => {
  const slashes = pattern.replaceAll("\\", "/");
  return (slashes.endsWith(" *") ? [slashes, slashes.slice(0, -2)] : [slashes]).map((form) => form.replace(/\*+/gu, "*"));
};

/** A letter as OpenCode compares it where it does not look at the case. */
function folded(letter: string): string {
  const upper = letter.toUpperCase();
  return upper.length !== 1 || (letter.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? letter : upper;
}
const same = (one: string | undefined, other: string | undefined, anyCase: boolean): boolean =>
  one === other || (anyCase && one !== undefined && other !== undefined && folded(one) === folded(other));

/** Whether a pattern without a special end matches a text, in no more steps than the product of their lengths.
 * `narrower`: the text is a pattern too, and a `?` does not match its `*`. */
function fits(pattern: string, text: string, { narrower = false, anyCase = false } = {}): boolean {
  let at = 0, star = -1, from = 0;
  for (let next = 0; next < text.length;) {
    if (pattern[at] === "*") { star = at++; from = next; }
    else if (pattern[at] === "?" ? !narrower || text[next] !== "*" : same(pattern[at], text[next], anyCase)) { at++; next++; }
    else if (star < 0) return false;
    else { at = star + 1; next = ++from; }
  }
  while (pattern[at] === "*") at++;
  return at === pattern.length;
}

/** Tells which texts a pattern matches, for a pattern that many texts are compared with. */
export const matcher = (pattern: string): ((value: string) => boolean) => {
  const forms = plain(pattern);
  return (value) => forms.some((form) => fits(form, value));
};
export const matches = (pattern: string, value: string): boolean => matcher(pattern)(value);

/** The rules about an action, which a rule names by a pattern too. */
export const rulesFor = (rules: Rule[], action: string): Rule[] => rules.filter((rule) => matches(rule.action, action)).map((rule) => ({ ...rule, action }));

/** More than this for one pair of patterns is not worth a longer list of rules. */
const MOST_PATTERNS = 60, MOST_STEPS = 50_000;
/** What is left of the steps for all pairs of a turn. Without any, no pair has an answer. */
export interface Work { left: number }

/** What two patterns without a special end both match. */
function meet(one: string, other: string, anyCase: boolean, work: Work): Set<string> | undefined {
  const known = new Map<number, Set<string>>(), most = Math.min(MOST_STEPS, work.left);
  let steps = 0;
  const from = (at: number, to: number): Set<string> => {
    const key = at * (other.length + 1) + to, before = known.get(key);
    if (before) return before;
    if (++steps > most) throw new RangeError("too many steps");
    const found = new Set<string>();
    const add = (start: string, rest: Set<string>) => {
      for (const pattern of rest) found.add(start === "*" && pattern.startsWith("*") ? pattern : start + pattern);
      if ((steps += rest.size) > most || found.size > MOST_PATTERNS) throw new RangeError("too many patterns");
    };
    const a = one[at], b = other[to];
    if (a === undefined && b === undefined) found.add("");
    else if (a === "*" && b === "*") { add("*", from(at + 1, to)); add("*", from(at, to + 1)); }
    else if (a === "*") { add("", from(at + 1, to)); if (b !== undefined) add(b, from(at, to + 1)); }
    else if (b === "*") { add("", from(at, to + 1)); if (a !== undefined) add(a, from(at + 1, to)); }
    else if (a !== undefined && b !== undefined && (a === "?" || b === "?" || same(a, b, anyCase))) add(a === "?" ? b : a, from(at + 1, to + 1));
    known.set(key, found);
    return found;
  };
  try { return from(0, 0); } catch { return undefined; } finally { work.left -= steps; }
}

/** Patterns that together match what both patterns match; undefined when that takes too many. */
export function overlap(one: string, other: string, anyCase = false, work: Work = { left: Infinity }): string[] | undefined {
  const found = new Set<string>();
  if ((work.left -= one.length + other.length) < 0) return undefined;
  for (const left of plain(one)) {
    for (const right of plain(other)) {
      const both = left === "*" ? [right] : right === "*" || left === right ? [left] : meet(left, right, anyCase, work);
      if (!both) return undefined;
      for (const pattern of both) found.add(pattern);
    }
  }
  const covers = (wide: string, narrow: string) => fits(wide, narrow, { narrower: true, anyCase });
  const all = [...found];
  const least = all.filter((pattern, index) => !all.some((wide, at) => at !== index && covers(wide, pattern) && (at < index || !covers(pattern, wide))));
  // The special end is right only where the shorter text is in both patterns too.
  const ends = (pattern: string) => pattern.endsWith(" *") && least.some((wide) => covers(wide, pattern.slice(0, -2)));
  return least.filter((pattern) => !least.some((longer) => longer === `${pattern} *`))
    .flatMap((pattern) => !pattern.endsWith(" *") || ends(pattern) ? [pattern] : [pattern.slice(0, -1), `${pattern.slice(0, -1)}?*`]);
}

/** The rules that make the answer of `standing` the stricter one of `mine` and `theirs` wherever a rule of `theirs` matches.
 * They follow the rules of `standing`. All rules are about one action, and the first one of `mine` matches everything.
 * Undefined when that takes too many rules. */
export function strictest(mine: Rule[], theirs: Rule[], standing: "mine" | "theirs", anyCase = false, work: Work = { left: Infinity }): Rule[] | undefined {
  const rules = new Map<string, Rule>();
  for (const their of theirs) {
    const whole = overlap(their.resource, their.resource, anyCase, work)?.sort().join("\n");
    let part: Array<{ resource: string; effect: string; before: string }> = [], changed = false;
    for (const rule of rules.values()) changed ||= overlap(rule.resource, their.resource, anyCase, work)?.length !== 0;
    for (const my of mine) {
      const both = overlap(my.resource, their.resource, anyCase, work);
      if (!both || whole === undefined) return undefined;
      if (both.toSorted().join("\n") === whole) part = [];
      part.push(...both.map((resource) => ({ resource, effect: stricter(my.effect, their.effect), before: standing === "mine" ? my.effect : their.effect })));
    }
    if (!changed && part.every((rule) => rule.effect === rule.before)) continue;
    const effect = part[0]?.effect;
    const next = effect !== undefined && part.every((rule) => rule.effect === effect) ? [{ resource: their.resource, effect }] : part;
    for (const { resource, effect } of next) {
      rules.delete(resource);
      rules.set(resource, { action: their.action, resource, effect });
    }
    if (rules.size > 200) return undefined;
  }
  return [...rules.values()];
}
