import { joinFragments } from "../shared/live-call.ts";

export const NOTE_MAX_CHARS = 4_000;
const MAX_LINES = 200;

type Speaker = "person" | "voice";
interface Line {
  id: number;
  speaker: Speaker;
  startMs: number;
  parts: string[];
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

  /** Drops the person's lines that began at or before `throughMs`: their words already went to the bot. */
  dropHeard(throughMs: number): void {
    this.lines = this.lines.filter((line) => line.speaker !== "person" || line.startMs > throughMs);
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
      const text = `${line.speaker === "person" ? "Person" : "Voice"}: ${joinFragments(line.parts)}`;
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

  private add(speaker: Speaker, text: string, atMs: number): void {
    if (!text.trim()) return;
    if (Number.isFinite(atMs)) this.lastMs = atMs;
    const last = this.lines[this.lines.length - 1];
    if (last?.speaker === speaker && !last.sealed) {
      last.parts.push(text);
      return;
    }
    this.lines.push({ id: this.nextId++, speaker, startMs: this.lastMs, parts: [text], sealed: false });
    if (this.lines.length > MAX_LINES) this.lines.shift();
  }
}
