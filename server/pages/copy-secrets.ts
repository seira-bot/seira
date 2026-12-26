// What a page that other people can open doesn't show of its original: anything that looks like a password or a key,
// whether it stands in one text, runs over several, or is given away in one place and repeated in another.
import type { InlineMark } from "../../shared/document-inline.ts";
import { heldSecretSpans, joinSpans, mask, privateKeySpans, scrubHeldSecrets, secretSpans, type Span } from "../../shared/redact.ts";

/** A part of a formatted text with one look. */
export interface Piece {
  text: string;
  marks: readonly InlineMark[];
  href?: string;
  /** The text is the caption of a picture that stands here. */
  picture?: true;
}

/** A text as the page shows it. One in a table has the number of its column. */
export interface ShownText {
  text: string;
  col?: number;
  /** What a formatted text is made of, in order. */
  pieces?: readonly Piece[];
}
/** One text alone, or the rows of a table or of a sheet's tab. */
export type ShownPart = ShownText | readonly (readonly ShownText[])[];

const rowsOf = (part: ShownPart): readonly (readonly ShownText[])[] => ("text" in part ? [[part]] : part);

/** No secret runs over it, so texts can be read in one go and still each alone. */
const SEPARATOR = "\n\u0000\n";
/** A secret with a look of its own is looked for everywhere, up to this many of them: each takes one more read of the whole.
 * None is longer than `LONGEST`, and past `PLACES` for all of them, more than any real page has, everything is hidden: each
 * takes memory. */
const REPEATED = 100, LONGEST = 256, PLACES = 250_000;
/** What stands before the value of a name that only ends in "key", such as `partition_key=`. That is often no secret. */
const SOME_KEY = /(?<!api|access|private|secret)[_-]keys?["']?\s*[:=]\s*["']?$/i;

/** The end of a name: "Password", "Wi-Fi password:", "Password (new)", "Password / PIN", and not "Password rules". Cost: no
 * character fits two parts of it, so there is one way to read a cell. Two ways for each "/" would double the time each. */
const NAMED = String.raw`\s*(?:\([^)]*\)\s*)?(?:[/&,+][^/&,+:=*]{1,30})*[:=*]*$`;
const PASSWORD = new RegExp(String.raw`(?:^|[\s_./&-])(?:passwords?|passwd|pwd|passphrases?|passcodes?)${NAMED}`, "i");
const KEY = new RegExp(String.raw`(?:^|[\s_./&-])(?:secrets?|tokens?|(?:api|access|private|secret)[\s_-]?keys?)${NAMED}`, "i");
/** The word for a password in the app's other languages, only as the whole cell. */
const PASSWORDS = new Set(["contraseña", "hasło", "kata sandi", "kennwort", "mot de passe", "mật khẩu", "parola", "passwort", "senha", "пароль", "पासवर्ड", "パスワード", "비밀번호", "密码", "密碼"]);
const NAME_MAX = 60, COLON = /[:：=]$/;
/** A word for a password anywhere in a text. "Parola" is not one here, since in Italian it means any word. */
const MENTION = new RegExp(String.raw`password|passwd|passphrase|passcode|(?<!\p{Script=Latin})(?:${[...PASSWORDS].filter((word) => word !== "parola").join("|")})`, "iu");

type Test = (text: string) => boolean;
const anything: Test = () => true, nothing: Test = () => false;
/** A name from a program, such as SMTP_PASSWORD or db.password. Beside it often stands what it is for, in words. */
const fromCode: Test = (text) => /^\S*[_.-]\S*$/.test(text);
/** One word of 8 or more characters with a letter and a digit, and no web address or name such as S3_BUCKET_NAME. */
const likePassword: Test = (text) => /^(?!\w+:\/\/|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$)(?=.*\p{L})(?=.*\p{N})\S{8,}$/u.test(text);
/** A word like that in which letters and digits take turns (a1b2c3), or make one long run. In color-red-500 they don't. */
const likeKey: Test = (text) => likePassword(text)
  && /\p{L}\p{N}+\p{L}|\p{N}\p{L}+\p{N}|(?<![\p{L}\p{N}])(?=\p{L}*\p{N})(?=\p{N}*\p{L})[\p{L}\p{N}]{16,}/u.test(text);
/** Hardly the name of something: it has a digit or a sign, or a very long word. */
const likeValue: Test = (text) => /[^\p{L}\p{M}\s'’.,&()/:-]|\p{L}{12,}/u.test(text);

/** What stands below a cell. */
interface Below {
  /** The next cell is alone in its row. */
  alone: boolean;
  /** Any of them looks like a password. */
  secret: boolean;
  /** Any of them is hardly a name. */
  values: boolean;
}

/** The cells that hold what another cell names. A heading names all that stands below it, a label what stands beside it.
 * With "Password" that is hidden whatever it says, both ways when it can be either, and below a label too what looks like a
 * password. "Token" and "Secret" name other things too, and a name from a program can have words beside it, so with those
 * only what looks like a key or a password is hidden. */
function* namedValues(rows: readonly (readonly ShownText[])[]): Generator<ShownText> {
  const filled = rows.map((row) => row.filter(({ text }) => text.trim())), column = (cell: ShownText) => cell.col ?? 0;
  const nameOf = ({ text }: ShownText) => {
    const name = text.trim();
    if (name.length > NAME_MAX) return null;
    const word = name.length < 20 ? name.replace(/[\s:：=*]+$/, "") : "";
    return PASSWORD.test(name) || PASSWORDS.has(word.toLowerCase()) || word === "PIN" ? "password" : KEY.test(name) ? "key" : null;
  };

  const below = new Map<ShownText, Below>(), seen = new Map<number, Below>();
  for (const row of [...filled].reverse()) for (const cell of row) {
    const under = seen.get(column(cell));
    if (under && nameOf(cell)) below.set(cell, under);
    seen.set(column(cell), { alone: row.length === 1, secret: under?.secret || likePassword(cell.text.trim()), values: under?.values || likeValue(cell.text) });
  }

  const columns = new Map<number, Test>();
  /** The columns filled in the row above, and how many rows of more than one cell stand above this one. */
  let above: ReadonlySet<number> = new Set(), lines = 0;
  for (const row of filled) {
    let beside = nothing, along = nothing, across = false, words = lines === 1;
    const headings = row.length > 1 && row.every(({ text }) => COLON.test(text.trim()));
    for (const [at, cell] of row.entries()) {
      const col = column(cell), text = cell.text.trim(), name = nameOf(cell), afterWords = words;
      words &&= !likeValue(text);
      if (columns.get(col)?.(text) || (!name && (beside(text) || along(text) || (across && above.has(col))))) yield cell;
      beside = nothing;
      if (!name) continue;
      const next = row[at + 1], right = next && column(next) === col + 1 ? next : null, under = below.get(cell);
      const top = !above.has(col), colon = COLON.test(text), code = fromCode(text);
      const heading = under !== undefined && (headings || (code ? top && !colon && !(right && at === 0)
        : right ? !colon && (top ? under.values || !likeValue(right.text) : at > 0 && under.secret)
        // With nothing beside it, it can also be a label whose value was emptied: then the row above has one.
        : !above.has(col + 1) && (!colon || under.alone)));
      // On top, or below one line of facts with only words before it, it can be a heading as well. In a numbered list it isn't.
      const unsure = at > 0 && !code && (top || afterWords);
      const down = name === "password" ? (heading || unsure ? anything : likePassword) : heading ? likeKey : nothing;
      if (down !== nothing && columns.get(col) !== anything) columns.set(col, down);
      // First in its row, a heading can be a label after all.
      if (heading && (at > 0 || headings)) continue;
      along = name === "password" ? likePassword : likeKey;
      if (right) beside = name === "password" && !code ? anything : along;
      // First in its row below others, it can name all of its row: each column is then one network, door or person.
      across ||= at === 0 && name === "password" && !code && !heading;
    }
    // A text alone in its row is the title of what follows.
    above = new Set(row.length > 1 ? row.map(column) : []);
    lines = row.length > 1 ? lines + 1 : 0;
  }
}

/** A text to look through. `from`: where it starts in the text it comes from, or where each of its characters stands there. */
interface Reading { one: ShownText; text: string; from: number | readonly number[] }

/** A text as it stands. A formatted one is also read piece by piece, since a key can start right after a word that looks
 * different, and without the signs that show as they were typed and can stand in the middle of a key. */
function* readings(one: ShownText): Generator<Reading> {
  yield { one, text: one.text, from: 0 };
  if (!one.pieces) return;
  if (one.pieces.length > 1) {
    let from = 0;
    for (const { text } of one.pieces) {
      yield { one, text, from };
      from += text.length;
    }
  }
  if (/[*~`]/.test(one.text)) {
    const from: number[] = [];
    let text = "";
    for (let at = 0; at < one.text.length; at++) if (!"*~`".includes(one.text[at]!)) { text += one.text[at]; from.push(at); }
    yield { one, text, from };
  }
}

/** Where the secrets stand that their look gives away, and each other place that repeats one of those. */
function givenAway(all: string): Span[] {
  const spans = secretSpans(all), repeated = new Set<string>();
  for (let [from, to] of spans) {
    if (repeated.size === REPEATED) break;
    // The dot that ends a sentence is no part of it.
    while (to > from && !/[\p{L}\p{N}]/u.test(all[to - 1]!)) to--;
    if (to - from > LONGEST) continue;
    const secret = all.slice(from, to), like = SOME_KEY.test(all.slice(Math.max(from - 20, 0), from)) ? likeKey : likePassword;
    if (like(secret)) repeated.add(secret);
  }
  let places = 0;
  for (const secret of repeated) for (let at = all.indexOf(secret); at >= 0; at = all.indexOf(secret, at + secret.length)) {
    if (++places > PLACES) return [[0, all.length]];
    spans.push([at, at + secret.length]);
  }
  return joinSpans(spans);
}

/** Where the held secrets stand in texts that are read as one. They have no look, so each text is asked alone. */
function heldIn(list: readonly Reading[]): Span[] {
  let start = 0;
  return list.flatMap(({ text }) => {
    const spans = heldSecretSpans(text).map(([from, to]): Span => [start + from, start + to]);
    start += text.length + SEPARATOR.length;
    return spans;
  });
}

function withMasks(text: string, places: readonly Span[]): string {
  let out = "", at = 0;
  for (const [from, to] of places) {
    out += text.slice(at, from) + mask(text.slice(from, to));
    at = to;
  }
  return out + text.slice(at);
}

/** The pieces without the hidden places. Security: a link that loses any of its words loses its address too, which can say
 * the same. In `postgres://ada:password@example.com`, `password@example.com` reads as a mail address. */
function safePieces({ text, pieces = [] }: ShownText, places: readonly Span[], unsafe: Test): Piece[] {
  const out: Piece[] = [];
  let start = 0, place = 0;
  for (let first = 0, last; first < pieces.length; first = last) {
    const { href } = pieces[first]!;
    let end = start;
    for (last = first; last < pieces.length && (last === first || (href !== undefined && pieces[last]!.href === href)); last++) end += pieces[last]!.text.length;
    while (place < places.length && places[place]![1] <= start) place++;
    const lost = href !== undefined && (unsafe(href) || (place < places.length && places[place]![0] < end));
    for (const piece of pieces.slice(first, last)) {
      const { href: _address, ...plain } = piece, shown = lost ? plain : piece, stop = start + piece.text.length;
      let at = start;
      for (let next = place; next < places.length && places[next]![0] < stop; next++) {
        const [from, to] = places[next]!;
        if (from > at) out.push({ ...shown, text: text.slice(at, from) });
        if (from >= start) out.push({ text: mask(text.slice(from, to)), marks: [] });
        at = Math.max(at, Math.min(to, stop));
      }
      if (at < stop || !piece.text) out.push({ ...shown, text: text.slice(at, stop) });
      start = stop;
    }
  }
  return out;
}

const decoded = (address: string): string => {
  try { return decodeURIComponent(address); } catch { return address; }
};

/** Where what looks like a password or a key stands. `parts`: everything the page shows, in the order it is read. A web
 * address that holds one is in `hidden` too, by its entry in `addresses`. */
function locate(parts: readonly ShownPart[]) {
  const tables = parts.map(rowsOf), texts = tables.flatMap((rows) => rows.flat()), hidden = new Map<ShownText, Span[]>();
  const hide = (one: ShownText, place: Span) => {
    const places = hidden.get(one);
    if (places) places.push(place);
    else hidden.set(one, [place]);
  };
  const look = (list: readonly Reading[], separator: string, find: (all: string) => Span[]) => {
    const spans = find(list.map(({ text }) => text).join(separator));
    let start = 0, first = 0;
    for (const { one, text, from } of list) {
      const end = start + text.length;
      while (first < spans.length && spans[first]![1] <= start) first++;
      for (let at = first; start < end && at < spans.length && spans[at]![0] < end; at++) {
        const a = Math.max(spans[at]![0], start) - start, b = Math.min(spans[at]![1], end) - start;
        hide(one, typeof from === "number" ? [from + a, from + b] : [from[a]!, from[b - 1]! + 1]);
      }
      start = end + separator.length;
    }
  };

  let cut = false;
  if (texts.some(({ text }) => text.includes("-----BEGIN "))) {
    // A table is read along its rows and down its columns: a key can run either way, and two can stand side by side.
    const down = tables.flatMap((rows) => rows.flat().sort((a, b) => (a.col ?? 0) - (b.col ?? 0)));
    for (const order of [texts, down]) look(order.map((one) => ({ one, text: one.text, from: 0 })), "\n", (all) => {
      const keys = privateKeySpans(all);
      cut ||= keys.at(-1)?.[1] === Infinity;
      return keys;
    });
  }
  for (const rows of tables) for (const cell of namedValues(rows)) hide(cell, [0, cell.text.length]);

  const addresses = new Map<string, ShownText>();
  for (const { pieces = [] } of texts) for (const { href } of pieces) if (href !== undefined && !addresses.has(href)) addresses.set(href, { text: href });
  const all = [...texts.flatMap((one) => [...readings(one)]), ...[...addresses.values()].flatMap((one) => [one.text, decoded(one.text)].map((text) => ({ one, text, from: 0 })))];
  look(all, SEPARATOR, (whole) => (scrubHeldSecrets(whole) === whole ? givenAway(whole) : joinSpans([...givenAway(whole), ...heldIn(all)])));

  return { texts, hidden, addresses, cut };
}

/** Hides, in place, what looks like a password or a key. `parts`: everything the page shows, in the order it is read.
 * `masked`: something was hidden. `cut`: a private key has no last line, so all that follows it was. `check`: nothing was,
 * and still a password is mentioned. */
export function hideSecrets(parts: readonly ShownPart[]): { masked: boolean; cut: boolean; check: boolean } {
  const { texts, hidden, addresses, cut } = locate(parts);
  for (const one of texts) {
    const places = joinSpans(hidden.get(one) ?? []);
    if (one.pieces) one.pieces = safePieces(one, places, (address) => hidden.has(addresses.get(address)!));
    one.text = withMasks(one.text, places);
  }
  const masked = hidden.size > 0;
  return { masked, cut, check: !masked && texts.some(({ text }) => MENTION.test(text) || /\bPIN\b/.test(text)) };
}

/** What `hideSecrets` would hide, as it is written, and the text it stands in. A web address counts whole. */
export function findSecrets(parts: readonly ShownPart[]): Array<{ one: ShownText; found: string }> {
  const { texts, hidden, addresses } = locate(parts);
  return texts.flatMap((one) => [
    ...joinSpans(hidden.get(one) ?? []).map(([from, to]) => one.text.slice(from, to)),
    ...(one.pieces ?? []).flatMap(({ href }) => (href !== undefined && hidden.has(addresses.get(href)!) ? [href] : [])),
  ].filter((found) => found.trim()).map((found) => ({ one, found })));
}

/** Each way a text is read for secrets, the web addresses in it included. */
export const waysToRead = (one: ShownText): string[] =>
  [...new Set([...[...readings(one)].map(({ text }) => text), ...(one.pieces ?? []).flatMap(({ href }) => (href === undefined ? [] : [href, decoded(href)]))])];
