import type { ErrorFacts } from "../../shared/bug-offer.ts";
import { failedTurnCause } from "../../shared/failed-turn.ts";
import { splitTranscriptCitations } from "../../src/lib/citations.ts";
import { PASTED_TEXT_CLOSE, PASTED_TEXT_OPEN } from "../../src/lib/composer-attachments.ts";
import { RAW_BOUND } from "../devs-report.ts";
import type { Message } from "../store.ts";

/** The most conversation rows a scan reads. */
export const SCANNED_LINES = 300;
/** A hard bound on raw error text, twice the bound the cleaners read: the cleaners cut first, with the cleaned end next to their cut dropped. */
export const RAW_INPUT = 2 * RAW_BOUND;
const iso = (at: number) => new Date(at).toISOString();
export const firstLine = (text: string | undefined) => (text ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "";

/** The person's own words: the text outside quotes and each quote's comment. Only a @devs there tags the message,
 * never one inside a message they quoted. */
export function ownWords(message: string): string[] {
  const { display, citations } = splitTranscriptCitations(message);
  return [display, ...citations.map((citation) => citation.comment ?? "")];
}

/** The message without the blocks the composer wraps around text the person pasted in (composeMessage): like a
 * quote, a @devs inside a paste is theirs to read, not a tag they typed. One pass over the lines; a block ends at its
 * first closing line, as the transcript reads it, and an opening line with no closing line after it stays as text. */
export function withoutPastes(message: string): string {
  const lines = message.split("\n");
  const kept: string[] = [];
  let open = -1;
  lines.forEach((line, index) => {
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (open < 0) {
      if (PASTED_TEXT_OPEN.test(bare)) open = index;
      else kept.push(line);
    } else if (PASTED_TEXT_CLOSE.test(bare)) open = -1;
  });
  return (open >= 0 ? kept.concat(lines.slice(open)) : kept).join("\n");
}

/** What went wrong in this conversation lately, as rows the server wrote: failed turns, failed tools, stops, notices. */
export function conversationProblems(lines: readonly Message[]): string[] {
  return problemRows(lines).map((row) => row.text);
}

/** The error a conversation row reports, as the error offer and the fingerprint read it; null for any other row. A notice, a
 * stop and a recovery are no error. */
export function errorFactsOf(line: Message): ErrorFacts | null {
  if (!line.tool) return null;
  const { name } = line.tool;
  const cause = failedTurnCause(name);
  if (cause !== null) {
    const { setup, claudeUpdate, limitResetsAt, place, nameCode } = line.tool;
    return { text: cause, setup, claudeUpdate, limitResetsAt, place, nameCode };
  }
  if (line.tool.ok !== false || /^(stopped|notice|recovery):/.test(name)) return null;
  return { text: (line.tool.output ?? "").slice(0, RAW_INPUT), tool: name };
}

/** The same rows with the time each one was written. */
function problemRows(lines: readonly Message[]): Array<{ at: number; text: string }> {
  const found: Array<{ at: number; text: string }> = [];
  for (const line of lines.slice(-SCANNED_LINES)) {
    const at = iso(line.at);
    const add = (text: string) => found.push({ at: line.at, text });
    if (line.kind === "activity" && line.tool) {
      const { name } = line.tool;
      const cause = failedTurnCause(name);
      if (cause !== null) add(`${at} turn failed: ${cause}${line.tool.setup ? " (needs setup)" : ""}`);
      else if (/^(stopped|notice|recovery):/.test(name)) add(`${at} ${name}`);
      else if (line.tool.ok === false) {
        const detail = firstLine((line.tool.output ?? "").slice(0, RAW_INPUT));
        add(`${at} tool ${name} failed${detail ? `: ${detail}` : ""}`);
      }
    } else if (line.role === "bot" && line.kind === "text" && line.turnSucceeded === false) {
      add(`${at} turn ${line.turnId ?? ""} ended without success`.replace("  ", " "));
    } else if (line.role === "user" && line.requestCancelled) {
      add(`${at} the person's request was stopped`);
    }
  }
  return found;
}
