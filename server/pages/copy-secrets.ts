// What a page that other people can open doesn't show of its original: anything that looks like a password or a key,
// whether it stands in one text or runs over several.
import { mask, privateKeySpans, redactSecretsInText } from "../../shared/redact.ts";

/** A text as the page shows it. One in a table has the number of its column. */
export interface ShownText { text: string; col?: number }
/** One text alone, or the rows of a table or of a sheet's tab. */
export type ShownPart = ShownText | readonly (readonly ShownText[])[];

const SEPARATOR = "\n\u0000\n";
/** A cell that names a password or a key: "Password", "Wi-Fi password:", "API key". */
const NAME = /(?:^|[\s_-])(?:passwords?|passwd|secrets?|tokens?|(?:api|access|private|secret)[\s_-]?keys?)\s*[:=]?$/i;
const NAME_MAX = 60;
/** One word of 8 or more characters with a letter and a digit, and no web address. */
const VALUE = /^(?!\w+:\/\/)(?=.*\p{L})(?=.*\p{N})\S{8,}$/u;

const rowsOf = (part: ShownPart): readonly (readonly ShownText[])[] => ("text" in part ? [[part]] : part);

/** What is left of each text that a private key runs through. A table is read along its rows and down its columns: a key
 * can run either way, and two can stand side by side. */
function withoutPrivateKeys(parts: readonly ShownPart[]): Map<ShownText, string> {
  const left = new Map<ShownText, string>(), hidden = new Map<ShownText, Array<[from: number, to: number]>>();
  const along = parts.flatMap((part) => rowsOf(part).flat());
  if (!along.some(({ text }) => text.includes("-----BEGIN "))) return left;
  const down = parts.flatMap((part) => rowsOf(part).flat().sort((a, b) => (a.col ?? 0) - (b.col ?? 0)));
  for (const order of [along, down]) {
    const keys = privateKeySpans(order.map(({ text }) => text).join("\n"));
    let start = 0, first = 0;
    for (const one of order) {
      const end = start + one.text.length;
      while (first < keys.length && keys[first]![1] <= start) first++;
      for (let at = first; start < end && at < keys.length && keys[at]![0] < end; at++) {
        const span: [number, number] = [Math.max(keys[at]![0] - start, 0), Math.min(keys[at]![1], end) - start], spans = hidden.get(one);
        if (spans) spans.push(span);
        else hidden.set(one, [span]);
      }
      start = end + 1;
    }
  }
  for (const [one, spans] of hidden) {
    let text = "", at = 0;
    spans.sort((a, b) => a[0] - b[0]);
    for (let next = 0; next < spans.length;) {
      let [from, to] = spans[next++]!;
      while (next < spans.length && spans[next]![0] <= to) to = Math.max(to, spans[next++]![1]);
      text += one.text.slice(at, from) + mask(one.text.slice(from, to));
      at = to;
    }
    left.set(one, text + one.text.slice(at));
  }
  return left;
}

/** The cells that look like a password or a key and stand to the right of one that names it, or below. */
function* namedValues(rows: readonly (readonly ShownText[])[]): Generator<ShownText> {
  const columns = new Set<number | undefined>();
  for (const row of rows) {
    let along = false;
    for (const cell of row) {
      const text = cell.text.trim();
      if (text.length <= NAME_MAX && NAME.test(text)) {
        along = true;
        columns.add(cell.col);
      } else if ((along || columns.has(cell.col)) && VALUE.test(text)) yield cell;
    }
  }
}

/** Hides, in place, what looks like a password or a key. `parts`: everything the page shows, in the order it is read.
 * Returns whether anything was hidden. */
export function hideSecrets(parts: readonly ShownPart[]): boolean {
  let hidden = false;
  const show = (one: ShownText, safe: string) => {
    hidden ||= safe !== one.text;
    one.text = safe;
  };
  for (const [one, safe] of withoutPrivateKeys(parts)) show(one, safe);
  for (const rows of parts.map(rowsOf)) {
    for (const cell of namedValues(rows)) show(cell, mask(cell.text));
    for (const row of rows) {
      // One look at a whole row is many times faster than one at each cell, and few rows hold a secret.
      const together = row.map((cell) => cell.text).join(SEPARATOR);
      if (redactSecretsInText(together) !== together) for (const cell of row) show(cell, redactSecretsInText(cell.text));
    }
  }
  return hidden;
}
