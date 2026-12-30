// What one @devs report carries to the Seira team's endpoint (POST /api/bug-reports on the Cloud origin): the person's
// message, the bot's summary when it wrote one, and facts the server gathers itself. Never the conversation, never a
// file. Everything passes redactReportText, and every field stays inside the endpoint's limits.
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";

import type { ErrorFingerprint } from "../shared/bug-offer.ts";
import { withoutCitationMarkers } from "../src/lib/citations.ts";
import { isSecretName, mask, maskPrivateAddresses, redactForExternalText, trailingSecretName, userInfoHoldsNamedSecret, valueFollows } from "./redact.ts";
import { clip, oneLine } from "./host/text-clip.ts";

/** The endpoint's limits, and ours inside them. The endpoint takes 10,000 description characters, 40 for appVersion and
 * platform, 262,144 for diagnostics and a 600 KB body. */
export const DEVS_REPORT_LIMITS = {
  description: 10_000, message: 3_000, summary: 2_000, seen: 3_000, steps: 2_000,
  field: 40, diagnostics: 48_000, problems: 20, problemChars: 300, performanceLines: 40, performanceChars: 1_200, logLines: 80, logLineChars: 400, body: 600 * 1024,
} as const;

/** The fields today's Admin reads for the person's address, and the reply-to one it is gaining; it ignores fields it
 * does not know, so both go. */
export const CONTACT_FIELDS = ["contactEmail", "contact"] as const;

export interface DevsReportPayload {
  installId: string;
  source: "bot";
  description: string;
  appVersion: string;
  platform: string;
  diagnostics: string;
  contactEmail?: string;
  contact?: string;
  /** The issue's title, from the bot's summary (see `reportTitle`); the relay takes up to 120 characters. Absent: the relay
   * takes the description's first line. */
  title?: string;
  /** What the relay groups reports by: one open issue per fingerprint, later reports become comments. */
  fingerprint?: ErrorFingerprint;
  /** `feature`: the person asks for something Seira does not do. The relay files it as a feature request. */
  kind?: ReportKind;
  /** The person's consent to the exact public text: the lowercase hex sha256 of the UTF-8 JSON array of title (or ""),
   * description, diagnostics, appVersion, platform and kind (or "bug"). Absent when the text was not approved as sent;
   * the relay then withholds its free text. */
  consent?: string;
}

export type ReportKind = "bug" | "feature";

export interface BotSummary { wentWrong: string; seen?: string; steps?: string; kind?: ReportKind; aboutBots?: readonly string[] }

export interface ReportedBot {
  id: string;
  name: string;
  engine: string;
  instanceId: string;
  model: string;
  effort?: string;
  variant?: string;
  health?: string;
  apps?: string;
  /** Folder access without a path, e.g. "every folder" or "only chosen folders: 2, can change: 1". */
  access?: string;
  approval?: string;
  /** Whether the bot's runs are boxed. */
  boxed?: "yes" | "no" | "unknown";
}

export interface DevsReportInput {
  installId: string;
  appVersion: string;
  platform: string;
  /** The operating system's name, release and architecture. */
  os: string;
  runsOn: string;
  node: string;
  uptimeSeconds: number;
  language?: string;
  now: number;
  threadId: string;
  messageId: string;
  groupId?: string;
  where: string;
  /** The person's message, @devs included. */
  message: string;
  /** Their words without the tag. */
  words: string;
  kind?: ReportKind;
  /** The people in the conversation: their names stay out of the public title (see `reportTitle`). */
  names?: readonly string[];
  /** Every bot of this install, and the names of group chats and of the conversation: they stay out of the public title too. */
  hiddenNames?: readonly string[];
  /** Words that stay in the public text although a name equals them: the engines of the reported bots. */
  keep?: readonly string[];
  /** How many bots named in `about_bots` match no bot. */
  notFound?: number;
  bots: ReportedBot[];
  summary?: { by: string; text: BotSummary };
  /** Why no bot wrote a summary. */
  noSummary?: string;
  problems: string[];
  /** Turn timings, usage limits and process use: numbers, fixed codes and opaque ids only. */
  performance?: string[];
  log: string[];
  /** One line per cloud computer used since the server started: its opaque id and counts, nothing it ran. */
  cloudComputers?: string[];
  contactEmail?: string;
}

// A redaction mark holds spaces, so a URL reads it as one piece.
const URL_IN_TEXT = /\bhttps?:\/\/(?:«redacted[^«»\r\n]*»|[^\s"'<>«»])+/gi;
const URL_MASK = "«redacted URL parameters»";

// The credentials of a URL glued to an earlier one. Masked after every other rule: a mark made first would cut a
// secret's name from its value. A mark in it needs its space, so it reads one way.
const LINK_CREDENTIALS = /(https?:\/\/)(?:«redacted [^«»\r\n]*»|[^\s"'<>/«»])*@/gi;

/** A URL keeps its scheme, host and path: credentials before the host, and its query and fragment, are masked. */
function redactUrl(url: string, at: number, whole: string): string {
  const rest = whole.slice(at + url.length, at + url.length + 200);
  const kept = (cut: string) => valueFollows(rest) ? trailingSecretName(cut) : "";
  const query = url.search(/[?#]/);
  const address = query < 0 ? url : url.slice(0, query);
  const userInfo = /^https?:\/\/([^/@]*)@/i.exec(address)?.[1];
  if (userInfo !== undefined && userInfoHoldsNamedSecret(userInfo)) {
    return `${address.slice(0, address.indexOf("//") + 2)}«redacted credentials»${kept(url)}`;
  }
  return address.replace(/^(https?:\/\/)[^/@]*@/i, "$1«redacted credentials»@")
    + (query < 0 ? "" : `?${URL_MASK}${kept(url.slice(query + 1))}`);
}

/** The values of this server's own secret-named environment variables, wherever they appear. */
export function environmentSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value && value.length >= 8 && isSecretName(name) ? [value] : []))
    .sort((a, b) => b.length - a.length);
}

/** The report's redaction. Each exact secret value becomes a URL-safe token first, so the URL rule sees whole URLs and no
 * rewrite can split a secret. Then the URL rule of a report, `redactForExternalText` (the one mask for every external
 * text) and private network addresses, because a report is read in public. The tokens become the final masks last. */
export function redactReportText(text: string, secrets: readonly string[] = environmentSecrets()): string {
  // A quote's encoded copy goes first: redaction cannot read inside it, and its readable fallback stays.
  let out = withoutCitationMarkers(text);
  const salt = randomUUID().replace(/-/g, "");
  const held = new Map<string, string>();
  for (const secret of secrets) {
    if (!secret || !out.includes(secret)) continue;
    const token = `sx${salt}n${held.size}x`;
    held.set(token, mask(secret));
    out = out.split(secret).join(token);
  }
  out = out.replace(URL_IN_TEXT, redactUrl);
  out = maskPrivateAddresses(redactForExternalText(out)).replace(LINK_CREDENTIALS, "$1«redacted credentials»@");
  for (const [token, masked] of held) out = out.split(token).join(masked);
  return out;
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
/** An address the endpoint accepts, lower-cased, or nothing: a bad one would refuse the whole report. */
export function contactAddress(value: string | null | undefined): string | undefined {
  const email = value?.trim().toLowerCase() ?? "";
  return email.length <= 254 && EMAIL.test(email) ? email : undefined;
}

const singleLine = (value: string) => oneLine(value.replace(/\p{Cc}+/gu, " "), DEVS_REPORT_LIMITS.field) || "unknown";
const iso = (at: number) => new Date(at).toISOString();
function duration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The start of `text` in at most `max` characters, cut at a line end. */
export function limitAtLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.lastIndexOf("\n", max - 2);
  return `${text.slice(0, cut > 0 ? cut : max - 2)}\n…`;
}

/** The most raw text any cleaner reads, and how much of the cleaned end next to that bound is dropped. */
export const RAW_BOUND = 64 * 1024;
const BOUND_TAIL = 200;

/** `text` cleaned before any display limit or normalization. Text past the raw bound is read only to the bound, and the cleaned
 * end next to the bound is dropped: a secret or a name that the bound splits never stays in part. */
export function boundedClean(clean: (text: string) => string, text: string): string {
  if (text.length <= RAW_BOUND) return clean(text);
  let head = text.slice(0, RAW_BOUND);
  // A key block that the cut leaves open starts a span the cleaners cannot close: the cut moves to its start.
  const open = head.lastIndexOf("-----BEGIN ");
  if (open >= 0 && head.indexOf("-----END ", open) < 0) head = head.slice(0, open);
  const out = clean(head);
  return out.slice(0, Math.max(0, out.length - BOUND_TAIL));
}

const cleaned = (redact: (text: string) => string, text: string, _max: number): string => boundedClean(redact, text);

function describe(input: DevsReportInput, redact: (text: string) => string): string {
  const field = (text: string | undefined, max: number) => (text ? clip(cleaned(redact, text, max), max) : "");
  const words = field(input.words, DEVS_REPORT_LIMITS.message) || "(no words besides @devs)";
  const lines = [words, "", `What they wrote: ${field(input.message, DEVS_REPORT_LIMITS.message)}`, `Where: ${redact(input.where)}`, ""];
  if (input.summary) {
    const { by, text } = input.summary;
    lines.push(`${redact(by)}'s summary: ${field(text.wentWrong, DEVS_REPORT_LIMITS.summary)}`);
    if (text.seen?.trim()) lines.push("", `What ${redact(by)} saw: ${field(text.seen, DEVS_REPORT_LIMITS.seen)}`);
    if (text.steps?.trim()) lines.push("", `Steps to reproduce: ${field(text.steps, DEVS_REPORT_LIMITS.steps)}`);
  } else {
    lines.push(`No summary from a bot: ${input.noSummary ?? "none was written"}.`);
  }
  return clip(lines.join("\n"), DEVS_REPORT_LIMITS.description);
}

function diagnose(input: DevsReportInput, redact: (text: string) => string): string {
  const lines = [
    "Seira @devs report", `Sent: ${iso(input.now)}`, `App version: ${input.appVersion}`, `Runs on: ${input.runsOn}`,
    `OS: ${input.os}`, `Node: ${input.node}`, `Server uptime: ${duration(input.uptimeSeconds)}`,
    ...(input.language ? [`Language: ${input.language}`] : []), `Install: ${input.installId}`,
    "", "## Conversation", `Conversation: ${input.threadId}`, `Message: ${input.messageId}`, ...(input.groupId ? [`Group chat: ${input.groupId}`] : []),
    `Summary from a bot: ${input.summary ? `yes, by ${input.summary.by} (report_bug)` : `no, ${input.noSummary ?? "none was written"}`}`,
    ...(input.notFound ? [`Named bots not found: ${input.notFound}`] : []),
  ];
  for (const bot of input.bots) {
    lines.push(`Bot: ${bot.name} (${bot.id})`, `  Engine: ${bot.engine} (${bot.instanceId}), model ${bot.model || "default"}${bot.effort ? `, effort ${bot.effort}` : ""}${bot.variant ? `, variant ${bot.variant}` : ""}`);
    if (bot.health) lines.push(`  Engine status: ${bot.health}`);
    if (bot.apps) lines.push(`  Connected apps: ${bot.apps}`);
    if (bot.access) lines.push(`  Access: ${bot.access}; approval: ${bot.approval ?? "unknown"}; boxed: ${bot.boxed ?? "unknown"}`);
  }
  if (input.kind === "feature") return limitAtLine(redact(lines.join("\n")), DEVS_REPORT_LIMITS.diagnostics);
  lines.push("", "## Recent problems in this conversation, newest last");
  const problems = input.problems.slice(-DEVS_REPORT_LIMITS.problems).map((line) => oneLine(cleaned(redact, line, DEVS_REPORT_LIMITS.problemChars), DEVS_REPORT_LIMITS.problemChars));
  lines.push(...(problems.length ? problems : ["(none)"]));
  if (input.cloudComputers?.length) lines.push("", "## Cloud computers since the server started", ...input.cloudComputers.slice(0, DEVS_REPORT_LIMITS.problems).map((line) => oneLine(cleaned(redact, line, DEVS_REPORT_LIMITS.problemChars), DEVS_REPORT_LIMITS.problemChars)));
  if (input.performance?.length) lines.push("", ...input.performance.slice(0, DEVS_REPORT_LIMITS.performanceLines).map((line) => oneLine(cleaned(redact, line, DEVS_REPORT_LIMITS.performanceChars), DEVS_REPORT_LIMITS.performanceChars)));
  lines.push("", "## Server warnings and errors, newest last");
  const log = input.log.slice(-DEVS_REPORT_LIMITS.logLines).map((line) => oneLine(cleaned(redact, line, DEVS_REPORT_LIMITS.logLineChars), DEVS_REPORT_LIMITS.logLineChars));
  lines.push(...(log.length ? log : ["(none since the server started)"]));
  return limitAtLine(redact(lines.join("\n")), DEVS_REPORT_LIMITS.diagnostics);
}

/** Product and engine names are not private: no name rule removes them, whatever a person or a bot is called. */
export const PRODUCT_WORDS: ReadonlySet<string> = new Set([
  "seira", "claude", "codex", "gemini", "chatgpt", "gpt", "openai", "anthropic", "google", "antigravity", "grok", "groq", "xai", "deepseek", "kimi", "qwen",
  "mistral", "ollama", "openrouter", "opencode", "cursor", "copilot", "cline", "droid", "devin", "kiro", "hermes", "minimax", "cerebras", "llama", "meta",
]);

/** A name that is only a product word, or only a word in `keep`, stays in the text. */
export function keepsName(name: string, keep: readonly string[] = []): boolean {
  const lower = name.trim().toLowerCase();
  return PRODUCT_WORDS.has(lower) || keep.some((word) => word.trim().toLowerCase() === lower);
}

/** The title of a report whose words leave nothing safe to show on a public issue. */
export const GENERIC_REPORT_TITLE = "Bug report from Seira";
const TITLE_MAX = 80;
const TITLE_MIN = 8; // a shorter rest, such as "see", tells nothing
const TITLE_UNSAFE: RegExp[] = [
  /\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, // URLs with any scheme
  /(?<![\w])[a-z]:[\\/](?:[^\s"'<>|:*?\\/]+(?: [^\s"'<>|:*?\\/]+)*[\\/])*[^\s"'<>|:*?\\/]*/gi, // Windows paths (C:\... and C:/...); a folder may hold single spaces
  /\\\\[^\s\\/]+(?:[\\/](?:[^\s"'<>|:*?\\/]+(?: [^\s"'<>|:*?\\/]+)*[\\/])*[^\s"'<>|:*?\\/]*)?/g, // UNC paths (\\host\share); a folder may hold single spaces
  /[^\s@]+@[^\s@]+/g, // email addresses
  /(?<![\w])@[\w-]+/g, // account names: they would ping someone on a public issue
  /(?<![\w.-])(?:~|\.{1,2})\\\S*/g, // paths with a back slash
  /(?<![\w.-])(?:[~/.]{1,2}\/|\/)[^\s]*/g, // file paths
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, // IPv4 addresses
  /(?<![\w:])(?:\[[\da-f:.%]+\](?::\d+)?|(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\w:]))/gi, // IPv6 addresses
  /\blocalhost\b(?::\d+)?/gi, // this machine
  /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d+)?(?:\/\S*)?/gi, // host-like words
  /\b[a-z][a-z0-9-]*:\d{2,5}\b/gi, // a host of one label with a port
];

/** This machine's own host name, whole and first label: no public title names it. */
export function ownHostNames(name = hostname()): string[] {
  return [name, name.split(".")[0] ?? ""].filter((part) => part.length >= 4);
}

/** One line for a public issue title: `text` with secrets redacted first, then its first line (and, by default, first
 * sentence) without URLs, host names, addresses, paths, account names or the given names, cut to `max` characters.
 * Empty when nothing safe is left. */
export function cleanTitle(text: string | undefined, options: { redact: (text: string) => string; names?: readonly string[]; keep?: readonly string[]; max?: number; sentence?: boolean }): string {
  const max = options.max ?? TITLE_MAX;
  // Secrets go first, on the original text: another rule that cuts into a secret would leave a piece redaction cannot know.
  let line = boundedClean(options.redact, text ?? "").split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  line = line.replace(/«[^»]*»/g, " ");
  const names = [...new Set([...(options.names ?? []), ...ownHostNames()].map((name) => name.trim()).filter((name) => name.length >= 2 && !keepsName(name, options.keep)))].sort((a, b) => b.length - a.length);
  const strip = (text: string) => {
    let out = text;
    for (const unsafe of TITLE_UNSAFE) out = out.replace(unsafe, " ");
    for (const name of names) out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu"), " ");
    return out;
  };
  // A second pass after "_" and the other marks become spaces: a title cleaned twice stays the same, and nothing hidden by "_" is left.
  line = strip(strip(line).replace(/[\p{Cc}`*_#<>|]+/gu, " "));
  line = line.replace(/[\p{Cc}`*_#<>|]+/gu, " ").replace(/\s+/g, " ").replace(/\s+([,;:])/g, "$1").replace(/([,;:])(?:\s*[,;:])+/g, "$1").trim();
  const end = options.sentence === false ? -1 : line.search(/[.!?](?:\s|$)/);
  if (end > 0) line = line.slice(0, end);
  line = line.replace(/^[\s\-–—:;,.()[\]"']+|[\s\-–—:;,([\]"']+$/g, "");
  if (line.length > max) {
    const cut = line.lastIndexOf(" ", max - 1);
    line = `${line.slice(0, cut > max / 2 ? cut : max - 1).trimEnd()}…`;
  }
  return line.length >= TITLE_MIN && /\p{L}{2}/u.test(line) ? line : "";
}

/** The issue title: the first sentence of the bot's summary, else the person's words, each cleaned as above; the fixed
 * generic title when neither leaves one, so the relay never falls back to the description's first line. The names the
 * report knows (the people, this install, the bots) go out in the first pass, before the sentence and length cuts,
 * so a cut can never leave half of a name. */
export function reportTitle(input: Pick<DevsReportInput, "summary" | "words" | "installId" | "bots" | "names" | "hiddenNames" | "keep" | "kind">, redact: (text: string) => string): string {
  const names = [...personNameParts(input.names ?? []), ...(input.hiddenNames ?? []), input.installId, ...input.bots.map((bot) => bot.name), ...(input.summary ? [input.summary.by] : [])];
  const feature = input.kind === "feature";
  const title = (text: string | undefined) => {
    const clean = cleanTitle(feature ? withoutFeatureLabel(text) : text, { redact, names, keep: input.keep });
    return feature ? clean.charAt(0).toUpperCase() + clean.slice(1) : clean;
  };
  return title(input.summary?.text.wentWrong) || title(input.words) || GENERIC_REPORT_TITLE;
}

/** A person name and each word of 3 or more letters in it: a first name alone must not reach a public issue. */
export function personNameParts(names: readonly string[]): string[] {
  return [...new Set(names.flatMap((name) => [name.trim(), ...name.split(/[^\p{L}\p{N}]+/u).filter((word) => /\p{L}{3}/u.test(word))]).filter(Boolean))];
}

const FEATURE_LABEL = /^\s*([^:\n]{1,40}):\s*/;
/** The text without a leading label such as "Feature request, not a bug:". */
function withoutFeatureLabel(text: string | undefined): string | undefined {
  const label = text === undefined ? null : FEATURE_LABEL.exec(text);
  return text !== undefined && label && /feature|fitur/i.test(label[1]!) ? text.slice(label[0].length) : text;
}

/** `clean` is the full public cleaning of a text (names, paths, addresses); each field passes it before its length cut, so a cut never splits what it hides. */
export function buildDevsReport(input: DevsReportInput, secrets: readonly string[] = environmentSecrets(), clean?: (text: string) => string): DevsReportPayload {
  const redact = (text: string) => redactReportText(text, secrets);
  const publicly = clean ?? redact;
  const contact = contactAddress(input.contactEmail);
  const title = reportTitle(input, redact);
  return {
    installId: input.installId,
    source: "bot",
    description: describe(input, publicly),
    appVersion: singleLine(input.appVersion),
    platform: singleLine(input.platform),
    diagnostics: diagnose(input, publicly),
    title,
    kind: input.kind ?? "bug",
    ...(contact ? Object.fromEntries(CONTACT_FIELDS.map((name) => [name, contact])) : {}),
  };
}

/** The digest of what a report shows the person and what the relay files: title, description, diagnostics, version, platform and kind.
 * The person's confirmation and the relay's check both use it. */
export function publicDigest(payload: DevsReportPayload): string {
  return createHash("sha256").update(JSON.stringify([payload.title ?? "", payload.description, payload.diagnostics, payload.appVersion, payload.platform, payload.kind ?? "bug"])).digest("hex");
}

export function withoutContact(payload: DevsReportPayload): DevsReportPayload {
  const { contactEmail: _email, contact: _contact, ...rest } = payload;
  return rest;
}
