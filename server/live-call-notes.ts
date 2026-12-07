import { joinFragments } from "../shared/live-call.ts";

export const NOTE_MAX_CHARS = 4_000;
export const NOTE_WAIT_MS = 1_500;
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

  has(heard: boolean): boolean {
    return this.lines.some((line) => (heard || line.speaker === "voice") && line.parts.some((part) => part.text.trim()));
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

export type NoteResult = "sent" | "unsupported" | "no-session";

const waitFor = (work: Promise<unknown>): Promise<boolean> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), NOTE_WAIT_MS); timer.unref?.(); });
  return Promise.race([work.then(() => true), waited]).finally(() => clearTimeout(timer));
};

/** The talk of one call and the notes that carry it to the bot. */
export class CallNotes {
  readonly talk = new CallTalk();
  /** True once the engine took a note on this call. */
  passed = false;
  private enabled = true;
  private busy: Promise<void> | null = null;

  private readonly send: ((text: string) => Promise<NoteResult>) | null;
  private readonly allowed: () => boolean;

  constructor(send: ((text: string) => Promise<NoteResult>) | null, allowed: () => boolean) {
    this.send = send;
    this.allowed = allowed;
  }

  async beforeRequest(): Promise<void> {
    if (!this.send || !this.enabled) return;
    await waitFor(this.pass(false));
  }

  /** Null when no note is due; otherwise settles true when the note finished in time. */
  final(): Promise<boolean> | null {
    if (!this.send || !this.enabled || !this.talk.has(true)) return null;
    return waitFor(this.pass(true));
  }

  /** Never throws: a note that fails or hangs must not cost the call anything. */
  private pass(heard: boolean): Promise<void> {
    const send = this.send;
    if (!send || !this.enabled) return Promise.resolve();
    const run = async () => {
      while (this.busy) await this.busy;
      if (!this.enabled || !this.allowed()) return;
      const taken = this.talk.take({ heard });
      if (!taken) return;
      const sent = (async () => {
        try {
          const result = await send(taken.text);
          if (result === "sent") {
            taken.commit();
            this.passed = true;
          } else if (result === "unsupported") {
            this.enabled = false;
            this.talk.clear();
          }
        } catch {}
      })();
      this.busy = sent;
      await sent;
      if (this.busy === sent) this.busy = null;
    };
    return run();
  }
}
