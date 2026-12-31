// The bundle is pasted into public issues: the collector never reads secrets, and everything is scrubbed again here.
import fs from "node:fs";
import path from "node:path";

// Mirrors WORKSPACE_CREDENTIAL_ENV in server/credential-env.ts; a test asserts the two lists never drift apart.
export const CREDENTIAL_ENV_NAMES = [
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "CEREBRAS_API_KEY",
  "SEIRA_GROQ_API_KEY",
  "SEIRA_GREENFERENCE_API_KEY",
  "SEIRA_MODELGO_API_KEY",
  "SEIRA_META_API_KEY",
  "SEIRA_MINIMAX_API_KEY",
  "SEIRA_DEEPSEEK_API_KEY",
  "SEIRA_ANTHROPIC_API_KEY",
  "SEIRA_ANTHROPIC_API_URL",
  "SEIRA_HOSTED_MODEL_TOKEN",
  "SEIRA_HOSTED_MODELS",
  "OPENAI_COMPAT_API_KEY",
  "OPENAI_COMPAT_URL",
  "SEIRA_OPENAI_API_KEY",
  "SEIRA_OPENROUTER_API_KEY",
  "BOX_TOKEN",
  "OPENCODE_API_KEY",
  "SEIRA_TTS_KEY",
  "SEIRA_FISH_AUDIO_API_KEY",
  "SEIRA_GEMINI_API_KEY",
  "SEIRA_JEV_API_KEY",
  "SEIRA_OPENROUTER_DECIDER_KEY",
  "SEIRA_WORKERS_AI_TOKEN",
  "SEIRA_CUSTOM_DECIDER_KEY",
  "SEIRA_OPENAI_IMAGE_KEY",
  "SEIRA_CUSTOM_IMAGE_KEY",
  "SEIRA_GEMINI_IMAGE_KEY",
  "SEIRA_OPENAI_LIVE_KEY",
  "SEIRA_TREG_KEY",
  // Retired: still stripped, because an old environment can still set it.
  "SEIRA_POSTIZ_API_KEY",
  "COMPOSIO_API_KEY",
  "SEIRA_COMPOSIO_BROKER_TOKEN",
  "SEIRA_CLOUD_BOAT_TOKEN",
  "SEIRA_CLOUD_VOICE_TOKEN",
  "SEIRA_CLOUD_DECIDER_TOKEN",
  "SEIRA_CLOUD_AI_TOKEN",
  "SEIRA_CLOUD_X_TOKEN",
  "SEIRA_CLOUD_HOSTING_TOKEN",
  "SEIRA_CLOUD_CONNECTED_APPS_GRANT",
  // Private even though they are not traditional API credentials.
  "SEIRA_BROWSER_CONNECTION",
  "SEIRA_USER_DATA",
  "SEIRA_BOAT_API",
];

// Kept in parity with server/redact.ts: unmistakable token formats are masked wherever they appear, keyed or not.
const CREDENTIAL_TOKEN_FORMATS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxai-[A-Za-z0-9]{16,}/g,
  /\bgsk_[A-Za-z0-9]{40,}/g,
  /\bak_[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\bya29\.(?=[A-Za-z0-9_.-]{20})[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g, // google access tokens
  /\b1(?:\\?\/|%2[Ff]){2}(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{28,}/g, // google refresh tokens, also escaped in JSON or a query; the floor keeps `1//` comments
  /\bGOCSPX-[A-Za-z0-9_-]{20,}/g, // google oauth client secrets
  /\b4(?:\\?\/|%2[Ff])0(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{20,}/g, // google sign-in codes; mixed case keeps `4/0` fractions and hex paths
];
// Starts at the secret word, not at the start of the whole name: a free-length prefix is read again from every dot and
// hyphen in it, which costs quadratic time. The rest of the name stays in place either way.
const KEY_VALUE_PAIR =
  /((?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"',;)\]}]+)/gi;
const AUTHORIZATION =
  /\b(authorization)["']?\s*[:=]\s*(?:"|')?([A-Za-z][A-Za-z0-9_-]*\s+[A-Za-z0-9._~+/=-]+)(?:"|')?/gi;
const COOKIE = /\b((?:set-)?cookie)["']?\s*[:=]\s*("[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi;
const BEARER = /(\bbearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const PEM_BLOCK =
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g;

const mask = (value) => `«redacted ${value.length} chars»`;
const unquote = (value) => value.replace(/^["']|["']$/g, "");

// String.raw keeps \s and \] intact when embedded in the env-name regexes below.
const VALUE_PART = String.raw`("[^"]*"|'[^']*'|[^\s"',;)\]}]+)`;

// The credentials of a link glued to an earlier one. Masked after every other rule: a mark made first would cut a
// secret's name from its value, or make the value look already masked. A mark in it needs its space, so it reads one way.
const LINK_CREDENTIALS = /(https?:\/\/)(?:«redacted [^«»\r\n]*»|[^\s"'<>/«»])*@/gi;
// `scheme://user:password@host` for any scheme: a database address holds its password here. An earlier rule may have
// masked the scheme, so a mark counts as one. Same shape as the shared masker's rule.
const ADDRESS_PASSWORD = /(?<=(?:\b[a-z][a-z0-9+.-]*|»):\/\/)([^\s/:@'"]*:)([^\s/'"«»]+)@/gi;
const GLUED_FLAG = /--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)$/i;

// `<token>--token value`: once the token is masked, the flag stands against the mark. A value that is itself a
// name (`password:`) stays, so that a later masker still finds what follows it. The flag is matched forwards
// from the mark: a look back over the blanks would be read again at every blank of a long run. The value stops
// before a private key's opening line: a later masker needs it whole. It also stops before a flag glued to its
// end, unless an assignment comes next that a later masker would cut in two if it read its name as the flag's value.
const FLAG_AFTER_MARK = /(»--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)[ \t]+["']?)(?=[A-Za-z0-9._~+/=])(?![A-Za-z0-9._~+/=-]*["']?[ \t]*:)(?:(?!-----BEGIN |--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)(?![A-Za-z0-9._~+/=-])(?![\s"']*[A-Za-z0-9._~+/-]+(?:["']\s*[:=]|[ \t]+[:=]|:|=(?=[:=]*[\s"']))[ \t:=]*[^\s:=]))[A-Za-z0-9._~+/=-])+/gi;

// `<token>--token name=value`, `<token>--token name: value`: masking the name as the flag's value would leave
// the value with no name for a later masker, and a line can carry a second such pair, so the rest is masked.
const NAMED_AFTER_MARK = /(»--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)[ \t]+["']?)(?=[A-Za-z0-9._~+/-]+["']?[ \t]*[:=][ \t:=]*[^ \t=:])(.+)/gi;
const KEY_OPENING = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const KEY_CLOSING = /-----END [A-Z ]*PRIVATE KEY-----/g;
const LINE_END_FILL = new Set([" ", "\t", '"', "'", ":", "="]);
const WORD_AT_LINE_END = /(?:(--(?:token|password|passwd|api-key|apikey|secret|access-key|auth-token)|bearer)|(?:password|passwd|pwd|pass|token|secret|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)s?)$/i;

// Masks the rest of a line, but keeps what a later masker reads to find a secret on the following lines: the
// opening line of a private key that does not close here, or a flag or name that ends the line. An empty part is
// marked too: the mark keeps FLAG_AFTER_MARK from reading a kept name as the flag's value.
function maskRestOfLine(rest) {
  const closed = [...rest.matchAll(KEY_CLOSING)].at(-1)?.index ?? 0;
  KEY_OPENING.lastIndex = closed;
  const opening = KEY_OPENING.exec(rest);
  if (opening) {
    return `${mask(rest.slice(0, opening.index))}${opening[0]}${mask(rest.slice(opening.index + opening[0].length))}`;
  }
  // Walked back one character at a time: any number of blanks can follow the word, and each is read once.
  let end = rest.length;
  let assigns = false;
  while (end > 0 && LINE_END_FILL.has(rest[end - 1])) {
    end -= 1;
    assigns ||= rest[end] === ":" || rest[end] === "=";
  }
  const word = WORD_AT_LINE_END.exec(rest.slice(Math.max(0, end - 16), end));
  // A flag and `Bearer` take their value after a blank; a name needs `:` or `=`.
  const keep = word && (word[1] || assigns) ? end - word[0].length : rest.length;
  return `${mask(rest.slice(0, keep))}${rest.slice(keep)}`;
}

// Mirrors trailingSecretName and userInfoHoldsNamedSecret in shared/redact.ts.
const TRAILING_SECRET_NAME = new RegExp(
  `(?:(?:--)?(?:${CREDENTIAL_ENV_NAMES.join("|")}|api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|access[_-]?key|private[_-]?key|[_-]key|cookie)s?["']?[:=]?|bearer)$`,
  "i",
);
const NAMED_SECRET_IN_USER_INFO =
  /[,;|&@][^,;|&@]*?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|cookie)s?["']?[:=]/i;
const VALUE_START = /^["']?[ \t]*(?:[:=][ \t]*)?["']?(?=[^\s"',;&|:=])/;
const ANOTHER_NAME =
  /^(?:--|https?:\/\/|«redacted|[A-Za-z0-9_.-]+=(?!=*(?:[\s"']|$))|[^\s"']*?(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|pass|authorization|cookie|bearer|key)s?["']?(?=[:=\s]|$))/i;
const trailingSecretName = (cut, rest) => {
  const head = rest.slice(0, 200);
  const start = VALUE_START.exec(head);
  if (!start || ANOTHER_NAME.test(head.slice(start[0].length))) return "";
  return TRAILING_SECRET_NAME.exec(cut.slice(-64))?.[0] ?? "";
};

export function redactSecretsInLine(line) {
  let out = String(line ?? "");
  // Updater errors include signed redirect URLs: keep host and path, never userinfo, query or fragment.
  // A redaction mark holds spaces, so a URL reads it as one piece.
  out = out.replace(/\bhttps?:\/\/(?:«redacted[^«»\r\n]*»|[^\s"'<>])+/gi, (url, at, whole) => {
    const rest = whole.slice(at + url.length, at + url.length + 200);
    const query = url.search(/[?#]/);
    const address = query < 0 ? url : url.slice(0, query);
    const userInfo = /^https?:\/\/([^/]*)@/i.exec(address)?.[1];
    if (userInfo !== undefined && NAMED_SECRET_IN_USER_INFO.test(userInfo)) {
      return `${address.slice(0, address.indexOf("//") + 2)}«redacted credentials»${trailingSecretName(url, rest)}`;
    }
    return address.replace(/^(https?:\/\/)[^/]*@/i, "$1«redacted credentials»@")
      + (query < 0 ? "" : `?«redacted URL parameters»${trailingSecretName(url.slice(query + 1), rest)}`);
  });
  for (const name of CREDENTIAL_ENV_NAMES) {
    out = out.replace(
      new RegExp(`\\b(${name})["']?\\s*[:=]\\s*${VALUE_PART}`, "gi"),
      (_match, key, value) => `${key}=${mask(unquote(value))}`,
    );
  }
  out = out.replace(AUTHORIZATION, (_match, key, value) => `${key}=${mask(value)}`);
  out = out.replace(COOKIE, (_match, key, value) => `${key}=${mask(unquote(value))}`);
  out = out.replace(BEARER, (_match, lead, token) => `${lead}${mask(token)}`);
  out = out.replace(PEM_BLOCK, (_match, open, close) => `${open}«redacted private key»${close}`);
  out = out.replace(KEY_VALUE_PAIR, (_match, key, value) => {
    const marked = value.indexOf("«redacted");
    if (marked < 0) return `${key}=${mask(unquote(value))}`;
    // Text before a mark is part of the value and still readable. An `@` there ends the user info of a link, which
    // the last step still has to find.
    const head = unquote(value.slice(0, marked));
    if (head.includes("@")) return _match;
    return head ? `${key}=${mask(head)}${value.slice(marked)}` : _match;
  });
  for (const format of CREDENTIAL_TOKEN_FORMATS) {
    out = out.replace(format, (found, ...rest) => {
      // A token shape can run on into a flag; the flag stays when its value follows, so the value keeps a name.
      const [at, whole] = rest.slice(-2);
      const follows = /^[ \t]+["']?[A-Za-z0-9._~+/=]/.test(whole.slice(at + found.length, at + found.length + 8));
      const flag = follows ? (GLUED_FLAG.exec(found.slice(-16))?.[0] ?? "") : "";
      return `${mask(found.slice(0, found.length - flag.length))}${flag}`;
    });
  }
  out = out.replace(LINK_CREDENTIALS, "$1«redacted credentials»@");
  out = out.replace(ADDRESS_PASSWORD, (_match, user, password) => `${user}${mask(password)}@`);
  out = out.replace(NAMED_AFTER_MARK, (_match, flag, rest) => `${flag}${maskRestOfLine(rest)}`);
  return out.replace(FLAG_AFTER_MARK, (found, flag) => `${flag}${mask(found.slice(flag.length))}`);
}

export function decodeLogTail(buffer, truncated = false) {
  if (!Buffer.isBuffer(buffer)) return { tail: "", bytes: 0 };
  let complete = buffer;
  if (truncated) {
    const newline = buffer.indexOf(0x0a);
    complete = newline < 0 ? buffer.subarray(0, 0) : buffer.subarray(newline + 1);
  }
  return { tail: complete.toString("utf8"), bytes: complete.length };
}

/** The pre/post-open identity check closes the Windows gap where O_NOFOLLOW is unavailable. */
export function readSafeLogTail(logPath, maxBytes = 256 * 1024, platform = process.platform) {
  let handle = null;
  try {
    const before = fs.lstatSync(logPath);
    if (!before.isFile() || before.nlink !== 1) return null;
    const flags = fs.constants.O_RDONLY | (platform === "win32" ? 0 : fs.constants.O_NOFOLLOW);
    handle = fs.openSync(logPath, flags);
    const after = fs.fstatSync(handle);
    if (!after.isFile() || after.nlink !== 1) return null;
    if (before.dev !== after.dev || before.ino !== after.ino) return null;
    const start = Math.max(0, after.size - maxBytes);
    const buffer = Buffer.alloc(after.size - start);
    fs.readSync(handle, buffer, 0, buffer.length, start);
    return decodeLogTail(buffer, start > 0);
  } catch {
    return null;
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {}
    }
  }
}

// Metadata only: no URL, title, error message, command line or absolute path reaches the public export.
export const PROCESS_GONE_REASONS = new Set([
  "abnormal-exit",
  "clean-exit",
  "crashed",
  "integrity-failure",
  "killed",
  "launch-failed",
  "oom",
]);
const CHILD_PROCESS_TYPES = new Set([
  "GPU",
  "Pepper Plugin",
  "Pepper Plugin Broker",
  "Sandbox helper",
  "Unknown",
  "Utility",
  "Zygote",
]);
const MAIN_FAILURE_ORIGINS = new Set(["uncaughtException", "unhandledRejection"]);
export const ERROR_NAMES = new Set([
  "AggregateError",
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
]);

/** The kinds a crash report can have: the only values that reach desktop-crashes.log and the report id list. */
export const CRASH_REPORT_KINDS = new Set([
  "hang",
  "main-error",
  "native",
  "page-boundary",
  "renderer-error",
  "renderer-rejection",
  "renderer-stuck",
  "server-exit",
  "server-turn",
]);
const REPORT_ID = /^[0-9a-f]{32}$/;

export function known(value, allowed, fallback = "unknown") {
  return typeof value === "string" && allowed.has(value) ? value.replaceAll(" ", "-") : fallback;
}

function exitCode(value) {
  return Number.isSafeInteger(value) ? value : "unknown";
}

function safeErrorName(error) {
  try {
    return known(error?.name, ERROR_NAMES, "Error");
  } catch {
    return "Error";
  }
}

/** Unknown event shapes are dropped, not serialised, so new Electron fields cannot leak. */
export function formatDesktopCrashRecord(event = {}) {
  try {
    if (event.kind === "renderer") {
      const reason = known(event.reason, PROCESS_GONE_REASONS);
      if (reason === "clean-exit") return null;
      const surface = event.surface === "main-window" ? "main-window" : "auxiliary";
      return `event=render-process-gone surface=${surface} reason=${reason} exitCode=${exitCode(event.exitCode)}`;
    }
    if (event.kind === "child") {
      const reason = known(event.reason, PROCESS_GONE_REASONS);
      if (reason === "clean-exit") return null;
      const type = known(event.type, CHILD_PROCESS_TYPES);
      return `event=child-process-gone type=${type} reason=${reason} exitCode=${exitCode(event.exitCode)}`;
    }
    if (event.kind === "renderer-stuck") {
      const code = Number.isSafeInteger(event.exitCode) ? `${event.exitCode} hex=0x${(event.exitCode >>> 0).toString(16)}` : "unknown";
      return `event=renderer-stuck reason=${known(event.reason, PROCESS_GONE_REASONS)} exitCode=${code} next=${event.next === "dialog" ? "dialog" : "page"}`;
    }
    if (event.kind === "crash-report") {
      if (typeof event.id !== "string" || !REPORT_ID.test(event.id) || !CRASH_REPORT_KINDS.has(event.reportKind)) return null;
      return `event=crash-report id=${event.id} kind=${event.reportKind}`;
    }
    if (event.kind === "main") {
      const origin = known(event.origin, MAIN_FAILURE_ORIGINS, "uncaughtException");
      return `event=main-process-failure origin=${origin} error=${safeErrorName(event.error)}`;
    }
  } catch {
  }
  return null;
}

export function installDesktopCrashListeners({
  appTarget,
  processTarget,
  record,
  isShuttingDown = () => false,
  mainWebContents = () => null,
}) {
  const onMainFailure = (error, origin) => record({ kind: "main", error, origin });
  const onRendererGone = (_event, contents, details) => {
    if (isShuttingDown()) return;
    record({
      kind: "renderer",
      surface: contents === mainWebContents() ? "main-window" : "auxiliary",
      reason: details?.reason,
      exitCode: details?.exitCode,
    });
  };
  const onChildGone = (_event, details) => {
    if (isShuttingDown()) return;
    record({
      kind: "child",
      type: details?.type,
      reason: details?.reason,
      exitCode: details?.exitCode,
    });
  };

  processTarget.on("uncaughtExceptionMonitor", onMainFailure);
  appTarget.on("render-process-gone", onRendererGone);
  appTarget.on("child-process-gone", onChildGone);
  return () => {
    processTarget.off("uncaughtExceptionMonitor", onMainFailure);
    appTarget.off("render-process-gone", onRendererGone);
    appTarget.off("child-process-gone", onChildGone);
  };
}

const APP_INFO_KEYS = ["version", "platform", "arch", "electron", "node", "packaged", "uptimeSeconds"];

// Only booleans and finite numbers pass: strings can carry names, paths or account identifiers.
const isFiniteNumber = (value) => Number.isFinite(value) && Object.prototype.toString.call(value) === "[object Number]";

function summaryAllows(value) {
  if (Object.prototype.toString.call(value) === "[object Boolean]") return true;
  return isFiniteNumber(value);
}

function flattenSummary(input, prefix = "", depth = 0, out = {}) {
  if (!input || Object.prototype.toString.call(input) !== "[object Object]") return out;
  for (const [key, value] of Object.entries(input)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (Array.isArray(value)) continue;
    if (value && Object.prototype.toString.call(value) === "[object Object]" && depth < 3)
      flattenSummary(value, path, depth + 1, out);
    else out[path] = value;
  }
  return out;
}

export function buildDiagnosticsReport({
  appInfo = {},
  configSummary = {},
  desktopLogTail,
  updaterLogTail,
  logTail,
  performance,
  crashReportIds,
  now = new Date().toISOString(),
} = {}) {
  const lines = [];
  lines.push("Seira diagnostics");
  lines.push(`Generated: ${now}`);
  lines.push("");
  lines.push("## App");
  for (const key of APP_INFO_KEYS) {
    if (appInfo[key] === undefined || appInfo[key] === null) continue;
    lines.push(`${key}=${String(appInfo[key])}`);
  }
  lines.push("");
  lines.push("## Configuration");
  lines.push("# presence/count/mode only — credentials stay OS-encrypted and are never read");
  const summary = flattenSummary(configSummary);
  let shown = 0;
  for (const key of Object.keys(summary).sort()) {
    if (!summaryAllows(summary[key])) continue;
    lines.push(`${key}=${summary[key]}`);
    shown += 1;
  }
  if (!shown) lines.push("(no configuration summary available)");
  lines.push("");
  // The server's timings (GET /api/diagnostics/performance): numbers, fixed codes and opaque ids, scrubbed again here.
  if (typeof performance === "string" && performance.trim()) {
    for (const line of redactSecretsInLine(performance).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("## Performance");
    lines.push("(server timings unavailable)");
  }
  lines.push("");
  lines.push("## Desktop crash events — privacy-safe metadata only");
  if (desktopLogTail && desktopLogTail.trim()) {
    for (const line of redactSecretsInLine(desktopLogTail).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("(no desktop crash events available)");
  }
  lines.push("");
  lines.push("## Crash report ids");
  const reportIds = Array.isArray(crashReportIds) ? crashReportIds.filter((id) => typeof id === "string" && REPORT_ID.test(id)) : [];
  if (reportIds.length) for (const id of reportIds) lines.push(`id=${id}`);
  else lines.push("(no crash reports sent in the last 7 days)");
  lines.push("");
  lines.push(logTail && logTail.trim() ? "## Server log tail — known credential patterns auto-masked" : "## Server log tail");
  if (logTail && logTail.trim()) {
    for (const line of redactSecretsInLine(logTail).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("(server log unavailable)");
  }
  lines.push("");
  lines.push("## Updater log tail — credentials and URL parameters auto-masked");
  if (updaterLogTail && updaterLogTail.trim()) {
    for (const line of redactSecretsInLine(updaterLogTail).split(/\r?\n/)) lines.push(line);
  } else {
    lines.push("(updater log unavailable)");
  }
  lines.push("");
  return lines.join("\n");
}

export function diagnosticsFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `seira-diagnostics-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.txt`
  );
}

/** One line in the desktop crash log: refuses a link or a hard-linked target, starts over past maxBytes, owner-only. */
export function appendDesktopCrashRecord(file, maxBytes, record) {
  if (!record) return;
  let handle = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const win = process.platform === "win32";
    // On Windows an O_APPEND handle has no plain write access, so it cannot be truncated: write at an explicit offset there.
    const flags = fs.constants.O_WRONLY | (win ? 0 : fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
    let before = null;
    try {
      before = fs.lstatSync(file);
      if (!before.isFile() || before.nlink !== 1) return;
      handle = fs.openSync(file, flags);
    } catch (error) {
      if (error?.code !== "ENOENT") return;
      // O_EXCL makes first creation race-safe on Windows, which has no O_NOFOLLOW.
      try { handle = fs.openSync(file, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600); } catch { return; }
    }
    const stats = fs.fstatSync(handle);
    if (!stats.isFile() || stats.nlink !== 1) return;
    if (before && (before.dev !== stats.dev || before.ino !== stats.ino)) return;
    let offset = stats.size;
    if (stats.size >= maxBytes) { fs.ftruncateSync(handle, 0); offset = 0; }
    if (!win) fs.fchmodSync(handle, 0o600);
    const line = Buffer.from(`[${new Date().toISOString()}] ${record}\n`, "utf8");
    fs.writeSync(handle, line, 0, line.length, win ? offset : null);
  } catch {
  } finally {
    if (handle !== null) { try { fs.closeSync(handle); } catch {} }
  }
}

export function createServerLogger(open) {
  let stream;
  return (line) => {
    try {
      if (!stream) {
        const sink = open();
        sink.on("error", () => {
          if (stream === sink) stream = undefined;
        });
        stream = sink;
      }
      stream.write(`[${new Date().toISOString()}] ${line}\n`);
    } catch {
      stream = undefined;
    }
  };
}

/** Reads what the report needs: the local server's answers while it runs (`request`), and the ends of this app's logs. */
export async function collectDiagnostics({ request, logDir, crashLog, crashReportIds, appInfo }) {
  const asked = (route) => request(route, { signal: AbortSignal.timeout(3_000) }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  const configSummary = await asked("/api/config");
  const measured = await asked("/api/diagnostics/performance");
  const tail = (file) => readSafeLogTail(file)?.tail ?? "";
  return buildDiagnosticsReport({
    appInfo, crashReportIds,
    configSummary: configSummary ?? {}, performance: typeof measured?.text === "string" ? measured.text : "",
    logTail: tail(path.join(logDir, "server.log")),
    desktopLogTail: tail(crashLog),
    updaterLogTail: tail(path.join(logDir, "updater.log")),
  });
}
