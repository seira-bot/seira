export const WHATSAPP_TEXT_MAX = 4096;
export const WHATSAPP_CAPTION_MAX = 1024;
export const WHATSAPP_TYPING_EVERY_MS = 20_000;

const SPLIT = /(```[\s\S]*?```|`[^`\n]+`)/u;

function convertInline(text: string): string {
  return text
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/gu, "")
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/gu, "$1 ($2)")
    .replace(/\*\*([^*\n]+?)\*\*/gu, "\uE000$1\uE000")
    .replace(/__([^_\n]+?)__/gu, "\uE000$1\uE000")
    .replace(/(?<![*\w])\*(?=\S)([^*\n]*?\S)\*(?![*\w])/gu, "_$1_")
    .replace(/~~([^~\n]+?)~~/gu, "~$1~")
    .replace(/\uE000/gu, "*");
}

const isTableRow = (line: string) => /^\s*\|.*\|\s*$/u.test(line);
const isSeparator = (line: string) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/u.test(line) && line.includes("-") && line.includes("|");

function convertLine(line: string): string {
  if (isTableRow(line)) {
    if (isSeparator(line)) return "";
    const cells = line.trim().replace(/^\|/u, "").replace(/\|$/u, "").split("|").map((cell) => convertInline(cell.trim()));
    return cells.join(" · ");
  }
  const heading = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/u.exec(line);
  if (heading) return `*${convertInline(heading[1]!).replace(/\*/gu, "")}*`;
  return convertInline(line);
}

function convertProse(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (isTableRow(line) && isSeparator(line)) continue;
    out.push(convertLine(line));
  }
  return out.join("\n");
}

/** Markdown to WhatsApp formatting. Code spans and code blocks stay as written. */
export function toWhatsAppText(markdown: string): string {
  const parts: string[] = [];
  const pieces = markdown.split(/(```[\s\S]*?```)/u);
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (i % 2 === 1) {
      parts.push(piece.replace(/^```[^\n`]*\n/u, "```\n"));
      continue;
    }
    const spans = piece.split(SPLIT);
    // Line-level rules need whole lines, so convert prose line by line and keep spans verbatim.
    const protectedSpans: string[] = [];
    const masked = spans.map((span, index) => {
      if (index % 2 === 0) return span;
      protectedSpans.push(span);
      return `\uE001${protectedSpans.length - 1}\uE001`;
    }).join("");
    parts.push(convertProse(masked).replace(/\uE001(\d+)\uE001/gu, (_m, n: string) => protectedSpans[Number(n)]!));
  }
  return parts.join("");
}

function cutAt(text: string, max: number): number {
  const window = text.slice(0, max);
  const paragraph = window.lastIndexOf("\n\n");
  if (paragraph > 0) return paragraph;
  const line = window.lastIndexOf("\n");
  if (line > 0) return line;
  const sentence = Math.max(...[". ", "! ", "? "].map((mark) => window.lastIndexOf(mark)));
  if (sentence > 0) return sentence + 1;
  const word = window.lastIndexOf(" ");
  if (word > 0) return word;
  let hard = max;
  const code = text.charCodeAt(hard - 1);
  if (code >= 0xd800 && code <= 0xdbff) hard -= 1;
  return hard;
}

/** Splits at a paragraph, then a sentence, then a word, then a hard cut. No part is empty or over `max`. */
export function chunkText(text: string, max: number = WHATSAPP_TEXT_MAX): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const at = cutAt(rest, max);
    const part = rest.slice(0, at).trimEnd();
    if (part) parts.push(part);
    rest = rest.slice(at).trimStart();
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

export type WaMediaKind = "image" | "video" | "audio" | "document";

const MB = 1_000_000;
const DOCUMENT_MIMES = new Set([
  "application/pdf", "text/plain", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation", "application/octet-stream",
]);
const AUDIO_MIMES = new Set(["audio/aac", "audio/mp4", "audio/mpeg", "audio/amr", "audio/ogg", "audio/opus"]);

/** How a file of this MIME type and size goes out, or null when it is over the limit. */
export function outgoingMedia(mime: string, bytes: number): { kind: WaMediaKind; mime: string } | null {
  const type = mime.split(";")[0]!.trim().toLowerCase();
  if (bytes > 16 * MB) return null;
  if (type === "image/jpeg" || type === "image/png") {
    if (bytes <= 5 * MB) return { kind: "image", mime: type };
    return { kind: "document", mime: "application/octet-stream" };
  }
  if (type === "video/mp4" || type === "video/3gpp") return { kind: "video", mime: type };
  if (AUDIO_MIMES.has(type)) return { kind: "audio", mime: type };
  return { kind: "document", mime: DOCUMENT_MIMES.has(type) ? type : "application/octet-stream" };
}

export interface RateQueueOptions {
  limit?: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** FIFO; at most `limit` starts per rolling `windowMs`; one job at a time. */
export function createRateQueue(options: RateQueueOptions = {}): { run<T>(job: () => Promise<T>): Promise<T>; pending(): number } {
  const limit = options.limit ?? 12;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const starts: number[] = [];
  let waiting = 0;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(job: () => Promise<T>): Promise<T> {
      waiting += 1;
      const result = tail.then(async () => {
        for (;;) {
          const at = now();
          while (starts.length && at - starts[0]! >= windowMs) starts.shift();
          if (starts.length < limit) break;
          await sleep(starts[0]! + windowMs - at);
        }
        starts.push(now());
        waiting -= 1;
        return job();
      });
      tail = result.catch(() => undefined);
      return result;
    },
    pending: () => waiting,
  };
}

export interface TypingRefresherOptions {
  send: (messageId: string) => Promise<void>;
  every?: number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** One typing status at once, then again every `every` ms until `stop()`. */
export function createTypingRefresher(options: TypingRefresherOptions): { start(messageId: string): void; stop(): void } {
  const every = options.every ?? WHATSAPP_TYPING_EVERY_MS;
  const setTimer = options.setTimer ?? ((run, ms) => setInterval(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  let timer: unknown = null;
  const stop = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  return {
    start(messageId) {
      stop();
      const tick = () => { options.send(messageId).catch(() => {}); };
      tick();
      timer = setTimer(tick, every);
      (timer as { unref?(): unknown } | null)?.unref?.();
    },
    stop,
  };
}
