// The old server's side of the copy. It runs by itself once this server has stopped: it makes one export, sends it, waits
// until the new server has it in place and only then says the word that lets that server start. It asks the new server
// how far it is before each step, so a lost answer or a restart on either side repeats no more than it must.
import { randomBytes } from "node:crypto";
import { open } from "node:fs/promises";

import { z } from "zod";

import type { CloneCopyView } from "../../shared/clone.ts";
import { onlySkippable } from "../workspace-backup-space.ts";
import type { CloneMove } from "./clone-move.ts";
import { MAX_PART_BYTES } from "./incoming.ts";
import type { CopyOffer } from "./messages.ts";
import { reasonFor, systemReason } from "./reason.ts";

const MIN_PART_BYTES = 256 * 1024;
const PART_MS = 5 * 60_000;
const FIRST_WAIT_MS = 1_000;
const MAX_WAIT_MS = 30_000;
const LOOK_MS = 2_000;
/** How long it goes on without getting further than ever before. */
const PATIENCE_MS = 60 * 60_000;
/** How often the new server may lose the whole file while it puts it in place. */
const MAX_LOSSES = 3;

/** A proxy that asks to slow down, not the new server's own no. */
const LATER = new Set([408, 425, 429]);

const TEXT = {
  stuck: "The copy to the new server got no further for an hour. Check that server, then confirm the clone again, or undo it.",
  gone: "The new server doesn't wait for this clone any more. Undo it, then start again.",
  lost: "The new server got all the data and lost it again each time. Look there for too little memory or a full disk, then confirm the clone again, or undo it.",
  export: "This server couldn't make the copy of its data",
  file: "This server can't read the copy that it made of its data. Confirm the clone again, or undo it.",
} as const;

export type Answer = { got: "answer"; body: unknown } | { got: "refusal"; said: string; status: number } | { got: "nothing"; said?: string; odd?: true };

export interface OutgoingCopyDeps {
  move: Pick<CloneMove, "source">;
  /** Asks the new server for one step; `part` sends bytes. */
  call(address: string, step: string, body: unknown, options?: { ms?: number; signal?: AbortSignal; part?: { token: string; bytes: Buffer } }): Promise<Answer>;
  /** Exports this server's data under the operation's id once nothing else uses it. An error with the status 409 means
   * that something still does. `leaveOut`: without the files that can't be exported. */
  exportData(operation: string, password: string, signal: AbortSignal, leaveOut: boolean): Promise<{ path: string; bytes: number; sha256: string }>;
  /** Removes the operation's export, also one from before a restart. */
  removeExport(operation: string): void;
  log?: (line: string) => void;
  now?: () => number;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const statusShape = z.object({ state: z.string(), copy: z.object({ step: z.string(), received: z.number().optional(), problem: z.string().max(400).optional() }).optional() });
class Stop extends Error {
  readonly canLeaveOut: boolean;
  constructor(message: string, canLeaveOut = false) { super(message); this.canLeaveOut = canLeaveOut; }
}
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  if (signal.aborted) return done();
  const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); done(); };
  const timer = setTimeout(end, ms);
  timer.unref();
  signal.addEventListener("abort", end);
});

export function createOutgoingCopy({ move, call, exportData, removeExport, log = console.warn, now = Date.now, pause = sleep }: OutgoingCopyDeps) {
  type Made = { operation: string; path: string; offer: CopyOffer; offered: boolean };
  let made: Made | null = null;
  let running: { operation: string; stop: AbortController } | null = null;
  let progress: CloneCopyView | null = null;
  let problem: string | null = null;
  let canLeaveOut = false;
  let partBytes = MAX_PART_BYTES;

  const drop = (operation: string) => {
    made = null;
    try { removeExport(operation); } catch (error) { log(`clone move: could not remove the export (${reasonFor(error)})`); }
  };

  /** The new server works: nothing more goes out, also not after a restart. */
  const finished = (operation: string) => {
    drop(operation);
    progress = null;
    move.source.note(operation, "committed");
  };

  async function run(operation: string, address: string, leaveOut: boolean, signal: AbortSignal): Promise<void> {
    let last = now(), wait = FIRST_WAIT_MS, best = 0, losses = 0, installing = false;
    const further = () => { last = now(); wait = FIRST_WAIT_MS; };
    const again = async () => {
      if (now() - last >= PATIENCE_MS) throw new Stop(TEXT.stuck);
      await pause(wait, signal);
      wait = Math.min(wait * 2, MAX_WAIT_MS);
    };
    /** True when the new server took the step. No answer means later; a reason that it gives, or that this server finds, is the end. */
    const took = async (answer: Answer): Promise<boolean> => {
      if (signal.aborted) return false;
      if (answer.got === "answer") return true;
      if (answer.got === "refusal" && !LATER.has(answer.status)) throw new Stop(`The new server refused: ${answer.said}`);
      if (answer.got === "nothing" && answer.said) throw new Stop(answer.said);
      await again();
      return false;
    };
    if (made?.operation !== operation) made = null;
    while (!signal.aborted) {
      const asked = await call(address, "status", { operation }, { signal });
      if (!(await took(asked))) continue;
      const status = statusShape.safeParse(asked.got === "answer" ? asked.body : null).data;
      if (!status) throw new Stop("The new server gave an answer that this server can't use. Update both servers, then try again.");
      if (status.state === "committed") return finished(operation);
      if (status.state !== "staged") throw new Stop(TEXT.gone);
      const copy = status.copy ?? { step: "none" };
      const total: number | null = made?.offer.bytes ?? null;

      if (copy.step === "done") {
        progress = { step: "start", sent: total ?? 0, total };
        const answer = await call(address, "commit", { operation, confirmation: move.source.confirmation(operation) }, { signal });
        if (!(await took(answer))) continue;
        // Something in front of the new server can answer for it: only its own word counts.
        if (answer.got === "answer" && statusShape.safeParse(answer.body).data?.state === "committed") return finished(operation);
        await again();
        continue;
      }
      if (copy.step === "checking" || copy.step === "restarting") {
        if (!installing) further();
        installing = true;
        progress = { step: "install", sent: total ?? 0, total };
        if (now() - last >= PATIENCE_MS) throw new Stop(copy.step === "restarting" ? "The new server has the data. Restart it by hand to go on, then confirm the clone again." : TEXT.stuck);
        await pause(LOOK_MS, signal);
        continue;
      }
      if (installing) {
        installing = false;
        if (copy.step !== "failed" && ++losses >= MAX_LOSSES) throw new Stop(TEXT.lost);
      }
      if (copy.step === "failed" && made?.offered) {
        made.offered = false;
        throw new Stop(copy.problem ? `The new server says: ${copy.problem}` : TEXT.gone);
      }
      if (!made) {
        progress = { step: "export", sent: 0, total: null };
        const password = randomBytes(32).toString("base64url");
        let out: Awaited<ReturnType<typeof exportData>>;
        drop(operation);
        try { out = await exportData(operation, password, signal, leaveOut); } catch (error) {
          if (signal.aborted) return;
          if ((error as { status?: number }).status === 409) { await again(); continue; }
          log(`clone move: could not export the data (${reasonFor(error)})`);
          // The owner needs to know which file is in the way.
          throw new Stop(`${TEXT.export}: ${systemReason(error) ?? (error as Error).message}`, onlySkippable(error));
        }
        // An undo that came meanwhile has no use for it.
        if (signal.aborted) return drop(operation);
        made = { operation, path: out.path, offered: false, offer: { bytes: out.bytes, sha256: out.sha256, password, token: "" } };
        further();
      }
      if (!made.offered || copy.step !== "receiving") {
        // Another token each time: parts of an earlier try that are still under way must not land in this one.
        made.offer = { ...made.offer, token: randomBytes(32).toString("base64url") };
        if (!(await took(await call(address, "offer", { operation, offer: move.source.offer(operation, made.offer) }, { signal })))) continue;
        made.offered = true;
        progress = { step: "send", sent: 0, total: made.offer.bytes };
        continue;
      }
      const sent = await send(made, address, copy.received ?? 0, signal, (at) => {
        // What it lost and gets once more is no progress, however often that happens.
        if (at > best) { best = at; further(); }
      });
      if (sent === "again") { await again(); continue; }
      if (sent === "all" && await took(await call(address, "install", { operation, offer: move.source.offer(operation, made.offer) }, { signal }))) {
        further();
        installing = true;
      }
    }
  }

  async function send(from: Made, address: string, start: number, signal: AbortSignal, reached: (at: number) => void): Promise<"all" | "again"> {
    const { bytes, token } = from.offer, file = await open(from.path, "r");
    try {
      let at = start;
      progress = { step: "send", sent: at, total: bytes };
      while (at < bytes) {
        const part = Buffer.alloc(Math.min(partBytes, bytes - at));
        const { bytesRead } = await file.read(part, 0, part.length, at);
        if (bytesRead !== part.length) throw new Stop(TEXT.file);
        const answer = await call(address, `part?operation=${from.operation}&offset=${at}`, null, { ms: PART_MS, signal, part: { token, bytes: part } });
        if (signal.aborted) return "again";
        if (answer.got === "nothing" && answer.said) throw new Stop(answer.said);
        const received = answer.got === "answer" ? z.object({ received: z.number() }).safeParse(answer.body).data?.received : undefined;
        if (received !== at + part.length) {
          // A proxy may take less in one request, whatever it answers then.
          if (partBytes > MIN_PART_BYTES) partBytes = Math.max(MIN_PART_BYTES, partBytes / 2);
          return "again";
        }
        at = received;
        progress = { step: "send", sent: at, total: bytes };
        reached(at);
      }
      return "all";
    } finally { await file.close(); }
  }

  return {
    /** Starts the copy, or leaves the one under way alone. */
    start(operation: string, address: string, leaveOut = false): void {
      if (running?.operation === operation) return;
      running?.stop.abort();
      const mine = { operation, stop: new AbortController() };
      running = mine;
      problem = null;
      canLeaveOut = false;
      progress = null;
      partBytes = MAX_PART_BYTES;
      void run(operation, address, leaveOut, mine.stop.signal).catch((error: unknown) => {
        if (mine.stop.signal.aborted) return;
        problem = error instanceof Stop ? error.message : TEXT.file;
        canLeaveOut = error instanceof Stop && error.canLeaveOut;
        if (!(error instanceof Stop)) log(`clone move: the copy stopped (${reasonFor(error)})`);
      }).finally(() => { if (running === mine) running = null; });
    },
    /** Gives the copy up: nothing more goes out, and the export goes. */
    stop(operation: string): void {
      const exporting = running !== null && progress?.step === "export" && !made;
      running?.stop.abort();
      running = null;
      progress = null;
      problem = null;
      canLeaveOut = false;
      // One under way removes itself when it ends.
      if (exporting) made = null; else drop(operation);
    },
    view: (): { copy: CloneCopyView | null; problem: string | null; canLeaveOut: boolean; running: boolean } => ({ copy: progress, problem, canLeaveOut, running: running !== null }),
  };
}

export type OutgoingCopy = ReturnType<typeof createOutgoingCopy>;
