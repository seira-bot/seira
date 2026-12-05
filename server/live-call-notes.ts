import { joinFragments } from "../shared/live-call.ts";

export const NOTE_MAX_CHARS = 4_000;
const MAX_LINES = 200;

type Speaker = "person" | "voice";
interface Line {
  id: number;
  speaker: Speaker;
  parts: Array<{ text: string; atMs: number }>;
  sealed: boolean;
}

/** What was said aloud on a call and not yet passed to the bot, one line for each run of words from the same speaker. */
export class CallTalk {
  private lines: Line[] = [];
  private nextId = 0;
  private lastMs = 0;

  heard(text: string, atMs: number): void {
    this.add("person", text, atMs);
  }

  spoke(text: string, atMs: number): void {
    this.add("voice", text, atMs);
  }

  /** Drops the person's words heard at or before `throughMs`: they already went to the bot. */
  dropHeard(throughMs: number): void {
    for (const line of this.lines) {
      if (line.speaker === "person") line.parts = line.parts.filter((part) => part.atMs > throughMs);
    }
    this.lines = this.lines.filter((line) => line.parts.some((part) => part.text.trim()));
  }

  dropAllHeard(): void {
    this.lines = this.lines.filter((line) => line.speaker !== "person");
  }

  take(options: { heard: boolean }): { text: string; commit(): void } | null {
    const taken = this.lines.filter((line) => options.heard || line.speaker === "voice");
    const rendered: string[] = [];
    let size = 0;
    for (let i = taken.length - 1; i >= 0; i--) {
      const line = taken[i]!;
      const text = `${line.speaker === "person" ? "Person" : "Voice"}: ${joinFragments(line.parts.map((part) => part.text))}`;
      const cost = text.length + (rendered.length ? 1 : 0);
      if (size + cost > NOTE_MAX_CHARS) {
        if (!rendered.length) rendered.push(text.slice(-NOTE_MAX_CHARS));
        break;
      }
      rendered.unshift(text);
      size += cost;
    }
    if (!rendered.length) return null;
    for (const line of taken) line.sealed = true;
    const ids = new Set(taken.map((line) => line.id));
    return {
      text: rendered.join("\n"),
      commit: () => { this.lines = this.lines.filter((line) => !ids.has(line.id)); },
    };
  }

  clear(): void {
    this.lines = [];
  }

  /** Transcript deltas are fragments glued as sent, so a fragment of only a space still joins two words. */
  private add(speaker: Speaker, text: string, atMs: number): void {
    if (!text) return;
    if (Number.isFinite(atMs)) this.lastMs = atMs;
    const part = { text, atMs: this.lastMs };
    const last = this.lines[this.lines.length - 1];
    if (last?.speaker === speaker && !last.sealed) {
      last.parts.push(part);
      return;
    }
    if (!text.trim()) return;
    this.lines.push({ id: this.nextId++, speaker, parts: [part], sealed: false });
    if (this.lines.length > MAX_LINES) this.lines.shift();
  }
}
