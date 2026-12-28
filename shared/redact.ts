// Keeping secrets out of text that crosses a trust boundary: the native
// protocol log, tool titles, activity chips. The log keeps the shape (the
// name, the length) and loses the values.

/** Keep repeated redaction byte-for-byte stable. Persisted payloads can pass
 * through both a content scrub and the store-wide scrub; re-masking our own
 * marker would change its reported length (and any hash over the payload). */
const REDACTION_MARKER = /^«redacted \d+ chars»$/;

export const mask = (value: string) => (REDACTION_MARKER.test(value) ? value : `«redacted ${value.length} chars»`);

const SECRET_KEY_PARTS = ["token", "secret", "password", "passwd", "apikey", "api_key", "authorization", "auth_token"];

export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "seira_gate_upstream" || lower === "seira_remote_mcp_server" || lower.startsWith("seira_remote_mcp_config_")) return true;
  if (SECRET_KEY_PARTS.some((part) => lower.includes(part))) return true;
  return /(^|[_.-])keys?$/.test(lower);
}

// High precision on purpose: a generic "long hex/base64" heuristic would
// rewrite real code in the transcript, so only shapes that are unmistakably
// credentials match.

const KEY_PREFIXES: RegExp[] = [
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // desktop device and model-only credentials
  /\bseira_ec_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // a server's Estates connection
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // stripe secret and restricted keys
  /\bxai-[A-Za-z0-9_-]{20,}/g, // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g, // groq
  /\bcsk-[A-Za-z0-9]{32,}/g, // cerebras
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g, // meta model api
  /\bhf_[A-Za-z0-9]{30,}/g, // hugging face
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g, // pypi and testpypi api tokens (macaroons)
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g, // gitlab personal, deploy and runner tokens (routable ones carry .-parts)
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g, // slack app-level (socket mode) tokens
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // aws access key id, long-term (AKIA) or temporary STS (ASIA)
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g, // notion integration tokens
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g, // perplexity api keys
  /\bwhsec_[A-Za-z0-9_-]{20,}/g, // webhook secrets, alone or in an automation's address
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid api keys
  /\bbak_[A-Za-z0-9_-]{20,}/g, // Bot API keys
  /\bya29\.(?=[A-Za-z0-9_.-]{20})[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, // google access tokens
  /\b1(?:\\?\/|%2[Ff]){2}(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{28,}/g, // google refresh tokens, also escaped in JSON or a query; the floor keeps `1//` comments
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, // google oauth client secrets
  /\b4(?:\\?\/|%2[Ff])0(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{20,}/g, // google sign-in codes; mixed case keeps `4/0` fractions and hex paths
];
/** A jwt is found from its first dot, never from its `eyJ` start. A pattern that starts at `eyJ` and then runs over the
 * header re-scans the same unbroken run from each `eyJ` in it (`eyJ-eyJ-eyJ-…`), which costs quadratic time. The cheap
 * `(?=\.)` test comes first, so the look-behind runs only at a dot, and a dot ends the run it reads back over. */
const JWT_TAIL = /(?=\.)(?<=\beyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const KEY_PREFIX_TESTS = [...KEY_PREFIXES.map((re) => new RegExp(re.source)), new RegExp(JWT_TAIL.source)];
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Only shapes that are unmistakably a credential (a provider's key prefix, a private key block), never a name or a
 * placeholder: text holding one is a credential store, not instructions. */
export function holdsCredential(text: string): boolean {
  return PRIVATE_KEY_BLOCK.test(text) || KEY_PREFIX_TESTS.some((re) => re.test(text));
}
const BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
/** `Authorization: Basic dXNlcjpwYXNz`: the base64 is `user:password` in the clear. Only after an
 * Authorization header, so prose like "Basic configuration" stays. */
const BASIC_AUTH = /(\bAuthorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/]{4,}={0,2})(?![A-Za-z0-9._~+/=-])/gi;
const PEM_OPEN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_CLOSE = /-----END [A-Z ]*PRIVATE KEY-----/g;
/** key=value / key: value / key="value" where the key is secret-shaped.
 * The value must be a single token of some length; prose after a colon
 * ("password: leave blank…") has spaces and does not match.
 * Cost: the key starts at a word boundary or after an underscore. A pattern that first reads a free-length name prefix
 * re-reads the same run from each boundary in it (`a-a-a-…`), which costs quadratic time. The text before the key word
 * stays in place either way, because the replacement writes the key back unchanged. */
const KEY_VALUE =
  /((?:\b|(?<=_))(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
/** `X_KEY=value`, `xai-key=value`: an assignment to a name that ENDS in key
 * is a credential whatever the value looks like, so no length floor. The
 * separator before `key` is what keeps `hotkey=` and `keyboard=` out.
 * Cost: the name is read backwards, and only where an `=` follows. A `=` ends the run it reads back over, so each
 * character is read at most one time. */
const KEY_SUFFIX_ASSIGNMENT = /(?=s?=)(?<=\b[A-Za-z][A-Za-z0-9_-]*[_-]key)(s?=)(["']?)([A-Za-z0-9._~+/=-]+)\2/gi;
/** `"x_key": "value"`, `x_key: value`: the JSON and YAML forms. A colon also follows a name in code
 * (`{ sort_key: name }`), so only a value that looks like a key counts: 16 or more characters with a letter and a digit.
 * Cost: as `KEY_SUFFIX_ASSIGNMENT`, read backwards only where a `:` follows. */
const KEY_SUFFIX_COLON = /(?=s?["']?:)(?<=\b[A-Za-z][A-Za-z0-9_-]*[_-]key)(s?["']?:[ \t]*)(["']?)([A-Za-z0-9._~+/=-]{16,})\2/gi;
const looksLikeKey = (value: string) => /\d/.test(value) && /[A-Za-z]/.test(value);
/** `--token abc`, `--password=abc`: the flag names a secret; the value is
 * whatever single token follows, never another flag. */
const SECRET_FLAG = /(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?:=|\s+))(["']?)(?!-)([A-Za-z0-9._~+/=-]+)\2/gi;
/** `scheme://user:secret@host` — the password in a URL's userinfo. The user may be empty (`redis://:secret@host`) and
 * the password may hold `@`: it runs to the last `@` before the path. The scheme is read backwards from `://`, so a long
 * `a.a.a.…` run is never re-read from each of its boundaries.
 * A name=value rule in front of this one may have masked the scheme (`token=postgres://…`), so a mark, or the hole
 * `secretSpans` puts in its place, counts as a scheme too. */
const URL_USERINFO = /(?<=(?:\b[a-z][a-z0-9+.-]*|[»\uE000]):\/\/)([^\s/:@'"]*:)([^\s/'"«»]+)(@)/gi;
/** `secret=<token>=value`: the token is masked by its shape, which leaves the value after it with no name of its own. What
 *  is itself a name (`=pwd=value`, `=pwd: value`) stays, so that a later masker still finds what follows it. */
const VALUE_AFTER_MASKED = /(?<=(?:api[_-]?key|apikey|secret|token|password|passwd)s?=(?:«redacted \d+ chars»|\uE000+)=)(?![A-Za-z0-9._~+/-]*["']?(?:[ \t]*:|[ \t]+=|=+(?:[^\s="']|["'][^\s,;)\]}])|=[ \t]+[^\s=]))[A-Za-z0-9._~+/-]+={0,2}/gi;

// A saved website password has no shape: it is known by value. The server
// registers a scrubber for the values it holds, and every redaction below
// runs it first. Nothing registers one in a client, where this is a no-op.

/** What a held secret becomes wherever it would have appeared. */
export const HELD_SECRET_MASK = "••••••";

const heldSecretScrubbers = new Set<(text: string) => string>();

/** Register a scrubber for held secret values; returns its removal. */
export function addHeldSecretScrubber(scrub: (text: string) => string): () => void {
  heldSecretScrubbers.add(scrub);
  return () => { heldSecretScrubbers.delete(scrub); };
}

export function scrubHeldSecrets(text: string): string {
  if (!text || heldSecretScrubbers.size === 0) return text;
  let out = text;
  for (const scrub of heldSecretScrubbers) out = scrub(out);
  return out;
}

/** A place in a text: its first character, and the one after its last. */
export type Span = [from: number, to: number];

/** Places in order, with those that touch or overlap as one. */
export function joinSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** Where the held secrets of a text stand, as one place from the first of them to the last: a scrubber doesn't say
 * how long the value was. */
export function heldSecretSpans(text: string): Span[] {
  const safe = scrubHeldSecrets(text);
  if (safe === text) return [];
  const most = Math.min(text.length, safe.length);
  let head = 0, tail = 0;
  while (head < most && text[head] === safe[head]) head++;
  while (tail < most - head && text.at(-1 - tail) === safe.at(-1 - tail)) tail++;
  return [[head, text.length - tail]];
}

/** Private key blocks, found by scanning forward once. An END that no BEGIN has used is searched from where the last
 * search stopped, so a text with many BEGIN lines and no END costs linear time, not one scan to the end per BEGIN.
 * A BEGIN with no END is a block that text cut short: it runs to the end of the text and is masked as a whole. */
function maskPemBlocks(text: string): string {
  if (!text.includes("-----BEGIN ")) return text;
  const open = new RegExp(PEM_OPEN.source, "g");
  const close = new RegExp(PEM_CLOSE.source, "g");
  let out = "";
  let pos = 0;
  for (;;) {
    open.lastIndex = pos;
    const start = open.exec(text);
    if (!start) break;
    const bodyStart = start.index + start[0].length;
    close.lastIndex = bodyStart;
    const end = close.exec(text);
    if (!end) {
      // No END after this BEGIN, so none after a later BEGIN: the rest of the text is the key.
      out += `${text.slice(pos, start.index)}${start[0]}\n${mask(text.slice(bodyStart).trim())}`;
      return out;
    }
    out += `${text.slice(pos, start.index)}${start[0]}\n${mask(text.slice(bodyStart, end.index).trim())}\n${end[0]}`;
    pos = end.index + end[0].length;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

/** Where the private keys of a text stand, each from its BEGIN line to its END line. One without an END never ends: its
 * place goes on to `Infinity`. Linear, as `maskPemBlocks`. */
export function privateKeySpans(text: string): Span[] {
  const spans: Span[] = [], ends = [...text.matchAll(PEM_CLOSE)];
  let next = 0, until = 0;
  for (const { index } of text.matchAll(PEM_OPEN)) {
    if (index < until) continue;
    while (next < ends.length && ends[next]!.index < index) next++;
    const end = ends[next];
    until = end ? end.index + end[0].length : Infinity;
    spans.push([index, until]);
  }
  return spans;
}

const isWordCode = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || code === 95 || (code >= 97 && code <= 122);
const isTokenCode = (code: number) => isWordCode(code) || code === 45;

/** What stands in the place of a secret value. */
type Hide = (value: string) => string;

/** Jwt tokens: `JWT_TAIL` finds the two last segments, then the start of the header is the first `eyJ` in the
 * unbroken run before the dot that sits on a word boundary and leaves at least 8 header characters. */
function hideJwts(text: string, hide: Hide): string {
  if (!text.includes("eyJ")) return text;
  const tail = new RegExp(JWT_TAIL.source, "g");
  let out = "";
  let last = 0;
  for (const m of text.matchAll(tail)) {
    const dot = m.index;
    let runStart = dot;
    while (runStart > last && isTokenCode(text.charCodeAt(runStart - 1))) runStart--;
    let head = -1;
    for (let i = text.indexOf("eyJ", runStart); i !== -1 && i + 3 + 8 <= dot; i = text.indexOf("eyJ", i + 1)) {
      if (i === 0 || !isWordCode(text.charCodeAt(i - 1))) { head = i; break; }
    }
    if (head < 0) continue;
    const end = dot + m[0].length;
    out += text.slice(last, head) + hide(text.slice(head, end));
    last = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

/** The most text one call reads. Every matcher below reads its input in time linear in its length. This limit is a
 * second guard on the total work of the whole call, held-secret scrubbers included. Text over it is not skipped: it is
 * masked whole, before any stage runs, so nothing in it can pass through. */
export const REDACT_SCAN_LIMIT = 2 * 1024 * 1024;

/** UTF-8 size of a string, counted without a copy (shared code also runs where `Buffer` does not exist). */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? (i++, 4) : 3;
  }
  return bytes;
}

/** `head` plus a fill so the result has exactly `units` UTF-16 units and `bytes` UTF-8 bytes; null when that cannot be. */
function fillTo(head: string, units: number, bytes: number): string | null {
  const room = units - head.length;
  const extra = bytes - utf8Length(head) - room; // bytes past one per unit
  if (room < 0 || extra < 0 || extra > 2 * room) return null;
  const wide = extra >> 1, mid = extra & 1; // `€` adds 2 bytes, `é` adds 1
  return head + "x".repeat(room - wide - mid) + (mid ? "é" : "") + "€".repeat(wide);
}

/** An oversize text becomes a marker and a fill with the SAME length and the SAME UTF-8 size as the text. A caller that
 * counts the redacted text (a size limit, a page of rows, a file cap) then counts what it counted before, so the mask
 * cannot move a limit. The result is a pure function of the length and size, so a second pass returns it unchanged. */
function maskOversize(text: string): string {
  const units = text.length, bytes = utf8Length(text);
  // The marker is plain ASCII: the usual `«` takes 2 bytes, which an all-ASCII text has no room for. Without the marker
  // only when almost every character takes 3 bytes: the fill alone always fits.
  return fillTo(`[redacted ${units} chars]`, units, bytes) ?? fillTo("", units, bytes) ?? "";
}

/** A secret's name at the end of a longer match. It belongs to the value that follows it, not to the match. */
const GLUED_NAME = /(?:(?:--(?:auth-)?)?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|access[_-]?key|private[_-]?key|[_-]key|cookie)s?|bearer)$/i;
const ASSIGNS = /^["']?[ \t]*[:=]/;
const VALUE_START = /^["']?[ \t]*(?:[:=][ \t]*)?["']?(?=[^\s"',;&|:=])/;
const ANOTHER_NAME =
  /^(?:--|https?:\/\/|«redacted|[A-Za-z0-9_.-]+=(?!=*(?:[\s"']|$))|[^\s"']*?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|cookie|bearer|key)s?["']?(?=[:=\s]|$))/i;

/** Whether the text after a kept name starts with its value. A name kept in front of another name would take that
 * name as its value and leave the real value in the text. */
export function valueFollows(rest: string): boolean {
  const head = rest.slice(0, 200);
  const start = VALUE_START.exec(head);
  return start !== null && !ANOTHER_NAME.test(head.slice(start[0].length));
}

/** The name a URL or a query ends with. Security invariant: a masker that cuts a URL writes it back, or the value
 * after the next space or quote has no name left and stays in the text. */
export function trailingSecretName(cut: string): string {
  return /(?:(?:--)?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|access[_-]?key|private[_-]?key|[_-]key|cookie)s?["']?[:=]?|bearer)$/i.exec(cut.slice(-32))?.[0] ?? "";
}

/** True when the user info of a URL holds a separator and then a named secret: the `@` then ends a value, not the user
 * info, so no part of the rest of that URL is safe to keep. */
export function userInfoHoldsNamedSecret(userInfo: string): boolean {
  return /[,;|&@][^,;|&@]*?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|cookie)s?["']?[:=]/i.test(userInfo);
}

/** Every shape but a private key block. Only the values change, so `hide` alone decides where the rest of the text stands. */
function hideShapes(text: string, hide: Hide): string {
  let out = text;
  for (const re of KEY_PREFIXES) {
    out = out.replace(re, (m: string, at: number, whole: string) => {
      const rest = whole.slice(at + m.length, at + m.length + 200);
      const glued = GLUED_NAME.exec(m)?.[0] ?? "";
      // A flag and `Bearer` take their value after a space, a name needs `=` or `:`.
      const takesSpace = /^(?:--|bearer$)/i.test(glued) && /^[ \t]/.test(rest);
      const name = (ASSIGNS.test(rest) || takesSpace) && valueFollows(rest) ? glued : "";
      return `${hide(m.slice(0, m.length - name.length))}${name}`;
    });
  }
  out = hideJwts(out, hide);
  out = out.replace(BEARER, (_m, lead: string, tok: string) => `${lead}${hide(tok)}`);
  out = out.replace(BASIC_AUTH, (_m, lead: string, creds: string) => `${lead}${hide(creds)}`);
  out = out.replace(KEY_VALUE, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${hide(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_ASSIGNMENT, (_m, sep: string, quote: string, value: string) => `${sep}${quote}${hide(value)}${quote}`);
  out = out.replace(KEY_SUFFIX_COLON, (m, sep: string, quote: string, value: string) => (looksLikeKey(value) ? `${sep}${quote}${hide(value)}${quote}` : m));
  out = out.replace(SECRET_FLAG, (_m, flag: string, quote: string, value: string) => `${flag}${quote}${hide(value)}${quote}`);
  out = out.replace(URL_USERINFO, (_m, user: string, secret: string, at: string) => `${user}${hide(secret)}${at}`);
  out = out.replace(VALUE_AFTER_MASKED, (value) => hide(value));
  return out;
}

/** Stands in for one character of a value. It is for private use, so no shape has it. */
const HOLE = "\uE000";

/** Where the secrets that `redactSecretsInText` finds by their shape stand in a text, in order and apart. Private keys can
 * run over several texts (`privateKeySpans`), and held secrets have no shape (`heldSecretSpans`). */
export function secretSpans(text: string): Span[] {
  const safe = hideShapes(text, (value) => HOLE.repeat(value.length)), spans: Span[] = [];
  if (safe === text) return spans;
  for (let at = 0; at < text.length; at++) {
    const from = at;
    while (at < text.length && safe.charCodeAt(at) !== text.charCodeAt(at)) at++;
    if (at > from) spans.push([from, at]);
  }
  return spans;
}

export function redactSecretsInText(text: string): string {
  if (!text) return text;
  if (text.length > REDACT_SCAN_LIMIT) return maskOversize(text);
  // Held values first: a short one-time code is still a secret.
  const held = scrubHeldSecrets(text);
  if (held.length < 8) return held;
  return hideShapes(maskPemBlocks(held), mask);
}

/** Security invariant: a sentence's params are scrubbed like the English they fill, so a secret survives in neither. */
export function redactParams<T extends Record<string, string | number>>(params: T): T {
  return Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "string" ? redactSecretsInText(value) : value])) as T;
}

const AUTHORIZATION_HEADER = /\b(authorization|proxy-authorization)(["']?\s*[:=]\s*["']?)([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z0-9._~+/=-]+|[A-Za-z0-9._~+/=-]{8,})/gi;
const COOKIE_HEADER = /\b((?:set-)?cookie)(["']?\s*[:=]\s*)([^\r\n]+)/gi;
/** The value of a name that ends in pass, password, pwd, secret or token (`PGPASSWORD=`, `SMTP_PASS=`, `mail_pwd:`),
 * whatever characters it holds. Broader than `KEY_VALUE`, which also runs on code. */
const SECRET_NAME_VALUE = /(?<=(?:pass|passwd|password|pwd|secret|token)s?)(["']?[ \t]*[:=][ \t]*["']?)([^\s"'«»•]{6,})/gi;

/** The one mask for text that leaves this machine for an external destination: a GitHub issue, comment, pull request
 * or commit message, and a bug report. It masks credentials and secrets: the values in `secrets`, held secrets,
 * credential shapes, authorization and cookie headers, URL passwords, and the value of a secret-named setting.
 * It does not prove that free text is safe to publish: names, addresses, internal paths and business facts pass.
 * The caller still decides what to send. */
export function redactForExternalText(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret && out.includes(secret)) out = out.split(secret).join(mask(secret));
  out = out.replace(AUTHORIZATION_HEADER, (_m, key: string, sep: string, value: string) => `${key}${sep}${mask(value)}`);
  out = out.replace(COOKIE_HEADER, (_m, key: string, sep: string, value: string) => `${key}${sep}${mask(value.trim())}`);
  return redactSecretsInText(out).replace(SECRET_NAME_VALUE, (_m, sep: string, value: string) => `${sep}${mask(value)}`);
}

const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)/g;
const IPV6_PRIVATE = /(?<![0-9A-Za-z:.])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f])(?::[0-9a-f]{0,4}){2,7}(?:%[0-9A-Za-z._-]{1,16})?(?![0-9A-Za-z:])/gi;
export const PRIVATE_ADDRESS_MASK = "«private address»";

function isPrivateIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254);
}

/** Masks addresses of a private network: IPv4 in 10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16 and 127/8, and
 * IPv6 unique-local (fc00::/7) and link-local (fe80::/10). For text a person reads in public, not for code. */
export function maskPrivateAddresses(text: string): string {
  let out = text;
  if (out.includes(".")) {
    out = out.replace(IPV4, (match, a: string, b: string, c: string, d: string) => (isPrivateIpv4(Number(a), Number(b), Number(c), Number(d)) ? PRIVATE_ADDRESS_MASK : match));
  }
  return out.includes(":") ? out.replace(IPV6_PRIVATE, PRIVATE_ADDRESS_MASK) : out;
}

const WINDOWS_HOME = /[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s"'<>:]+/g;
const UNIX_HOME = /(?:\/var\/home\/|\/home\/|\/Users\/)[^\\/\s"'<>:]+/g;

/** Masks the home folder of a person: `/home/<name>`, `/var/home/<name>`, `/Users/<name>` and `C:\Users\<name>` become `~`. */
export function maskHomePaths(text: string): string {
  if (!/Users|home/.test(text)) return text;
  return text.replace(WINDOWS_HOME, "~").replace(UNIX_HOME, "~");
}

/** The mask for text that anyone can read: `redactForExternalText`, then private network addresses and home paths.
 * Same limits: it does not prove that free text is safe to publish. */
export function redactForPublicText(text: string, secrets: readonly string[] = []): string {
  return maskHomePaths(maskPrivateAddresses(redactForExternalText(text, secrets)));
}
