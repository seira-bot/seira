// The new server's side of the exchange with the old one. A pairing code of this server lets the old one stage it, once;
// from then on every step is a message that one of the two servers signed, so no sign-in is kept anywhere. The data comes in
// with incoming.ts.
import { randomBytes, timingSafeEqual } from "node:crypto";

import type { WorkspaceNeedsAction } from "../../shared/workspace-backup.ts";
import { PublicError } from "../public-error.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { CloneDrain, CloneMove } from "./clone-move.ts";
import type { CopyView, IncomingCopy } from "./incoming.ts";
import { type CloneMessage, type InstallationIdentity, verifiedMessage } from "./messages.ts";

/** How long a staged server waits for the old one to stop. */
export const STAGE_MS = 12 * 60 * 60_000;
export const GRANT_MS = 15 * 60_000;

export interface CloneTargetDeps {
  move: Pick<CloneMove, "identity" | "target" | "refusal">;
  host: { busy(): boolean; rest(): Promise<boolean>; waitsFor(): string[]; drain: CloneDrain };
  /** This server's version: it can't take the data of a newer one. */
  version: string;
  copy: Pick<IncomingCopy, "view" | "here" | "heldUp">;
  /** What a person must see to here after the last restore, as counts. */
  needs(): WorkspaceNeedsAction[];
  /** Uses up a pairing code. No session comes of it. */
  spendCode(code: string, source: string): ReturnType<SessionRegistry["spendCode"]>;
  /** Why this server can't take part, in a sentence, or null. */
  problem(): string | null;
  /** What of its own a clone would replace, for a sentence; null when it is new. */
  inUse(): string | null;
  /** Runs `work` while no update and no restart is under way. */
  whileIdle<T>(work: () => Promise<T>): Promise<T>;
  /** Starts this server again, so that it removes what an ended clone brought. */
  restart(): void;
  now?: () => number;
}

export type TargetView = { state: string; staged?: CloneMessage; copy?: CopyView; needs?: WorkspaceNeedsAction[] };

export function createCloneTarget({ move, host, version, copy, needs, spendCode, problem, inUse, whileIdle, restart, now = Date.now }: CloneTargetDeps) {
  let grant: { value: Buffer; until: number } | null = null;
  /** What `stage` is at work on: a cancel can arrive before anything is on disk. */
  const staging = new Set<{ operation: string; source: InstallationIdentity; cancelled: boolean }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const granted = (value: string) => {
    const given = Buffer.from(value);
    if (!grant || now() >= grant.until || given.length !== grant.value.length || !timingSafeEqual(given, grant.value)) {
      throw new PublicError("This sign-in for the clone has ended. Make a new pairing code on the new server.", 403);
    }
  };
  const ended = () => {
    clearTimeout(timer);
    restart();
  };
  const watch = () => {
    clearTimeout(timer);
    let staged: ReturnType<typeof move.target.current>;
    // A record that can't be read holds this server for as long as it stays so.
    try { staged = move.target.current(); } catch { return; }
    if (staged?.state !== "staged") return;
    timer = setTimeout(() => {
      try {
        if (move.target.state(staged.operation) !== "staged") return;
        move.target.expire(staged.operation);
        ended();
      } catch (error) { console.warn(`clone move: could not end a clone that is over (${(error as Error).message})`); }
    }, Math.max(0, staged.expiresAt - now()));
    timer.unref();
  };

  return {
    /** Ends a staged clone when its time is over. Called once at the start. */
    watch,
    /** Says who this server is and lets the holder of an admin's pairing code stage it. The code comes first: nobody
     * else learns anything about this server. */
    open(code: string, source: string): { identity: InstallationIdentity; grant: string; version: string } {
      const spent = spendCode(code, source);
      if (spent === "setup") throw new PublicError("That is the code that sets the new server up. Sign in to the new server with it first, then make a pairing code there.", 409);
      if (!spent.ok) throw new PublicError(spent.error, spent.status);
      if (!spent.scopes.includes("admin")) throw new PublicError("That code doesn't open this server as an admin.", 403);
      const said = problem();
      if (said) throw new PublicError(said, 409);
      const value = randomBytes(32).toString("base64url");
      grant = { value: Buffer.from(value), until: now() + GRANT_MS };
      return { identity: move.identity(), grant: value, version };
    },
    /** Holds this server for one clone. Asked again for the same one, it gives the same answer. */
    async stage(given: string, operation: string, source: InstallationIdentity): Promise<CloneMessage> {
      granted(given);
      const wanted = { operation, source, cancelled: false };
      const goesOn = () => { if (wanted.cancelled) throw new PublicError("This clone was cancelled.", 409); };
      staging.add(wanted);
      return whileIdle(async () => {
        goesOn();
        // The pairing code was good for a while, and this server may have changed since.
        const said = problem();
        if (said) throw new PublicError(said, 409);
        const last = move.target.current();
        if (last?.state === "staged") {
          if (last.operation === operation && last.source.installation === source.installation && last.source.key === source.key) return move.target.staged(operation);
          throw new PublicError("The new server already waits for another clone.", 409);
        }
        const own = inUse();
        if (own) throw new PublicError(`The new server isn't empty: it holds ${own}. A clone would replace what is on it, so choose a new one.`, 409);
        await host.rest();
        granted(given);
        goesOn();
        if (host.busy()) throw new PublicError(`The new server is still busy (${host.waitsFor().join(", ")}). Try again in a moment.`, 409);
        const staged = move.target.stage({ operation, source, expiresAt: now() + STAGE_MS, busy: () => host.busy() || inUse() !== null });
        watch();
        return staged;
      }).finally(() => { staging.delete(wanted); });
    },
    /** Gives a clone up on the signed word of the old server, which never stopped for it. */
    cancel(operation: string, cancel: unknown): TargetView {
      const cutOff = [...staging].filter((one) => one.operation === operation && verifiedMessage("cancel", { operation, source: one.source, target: move.identity() }, cancel));
      for (const one of cutOff) one.cancelled = true;
      if (cutOff.length && move.target.current()?.operation !== operation) return { state: "expired" };
      const before = move.target.state(operation);
      move.target.cancel(operation, cancel);
      if (before === "staged") ended();
      return { state: move.target.state(operation) };
    },
    commit(operation: string, confirmation: unknown): void {
      const before = move.target.state(operation);
      try {
        move.target.commit(operation, confirmation, () => copy.here(operation));
      } finally {
        if (before === "staged" && move.target.state(operation) !== "staged") {
          clearTimeout(timer);
          if (move.target.state(operation) === "expired") restart();
        }
      }
    },
    async revoke(operation: string, request: unknown): Promise<CloneMessage> {
      const now = move.target.current(), before = now?.operation === operation ? now.state : null;
      try {
        return await move.target.revoke(operation, request, host.drain);
      } catch (error) {
        const why = move.target.current()?.state === "expired" ? copy.heldUp(operation) : null;
        throw why ? new PublicError(why, 409) : error;
      } finally {
        if (before === "staged" && move.target.current()?.state === "expired") ended();
      }
    },
    /** Only the two servers know the operation. `staged` is the message that the old one needs before it may stop. */
    status(operation: string): TargetView {
      const state = move.target.state(operation);
      return state === "staged" ? { state, staged: move.target.staged(operation), copy: copy.view(operation) } : { state, ...(state === "committed" ? { needs: needs() } : {}) };
    },
  };
}

export type CloneTarget = ReturnType<typeof createCloneTarget>;
