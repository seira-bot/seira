// The new server's side of the exchange with the old one. A pairing code of this server lets the old one stage it, once;
// from then on every step is a message that one of the two servers signed, so no sign-in is kept anywhere.
import { randomBytes, timingSafeEqual } from "node:crypto";

import { PublicError } from "../public-error.ts";
import type { ExchangeResult } from "../sessions.ts";
import type { CloneDrain, CloneMove } from "./clone-move.ts";
import type { CloneMessage, InstallationIdentity } from "./messages.ts";

/** How long a staged server waits for the old one to stop. */
export const STAGE_MS = 12 * 60 * 60_000;
export const GRANT_MS = 15 * 60_000;

export interface CloneTargetDeps {
  move: Pick<CloneMove, "identity" | "target" | "refusal">;
  host: { busy(): boolean; rest(): Promise<boolean>; waitsFor(): string[]; drain: CloneDrain };
  /** Redeems a pairing code; `end` closes the session it opened. */
  pair: { redeem(code: string, source: string): ExchangeResult; end(sessionId: string): void };
  /** Why this server can't take part, in a sentence, or null. */
  problem(): string | null;
  /** It holds work of its own, which a clone would replace. */
  occupied(): boolean;
  /** Runs `work` while no update and no restart is under way. */
  whileIdle<T>(work: () => Promise<T>): Promise<T>;
  /** Starts this server again, so that it removes what an ended clone brought. */
  restart(): void;
  now?: () => number;
}

export type TargetView = { state: string; staged?: CloneMessage };

export function createCloneTarget({ move, host, pair, problem, occupied, whileIdle, restart, now = Date.now }: CloneTargetDeps) {
  let grant: { value: Buffer; until: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const granted = (value: string) => {
    const given = Buffer.from(value);
    if (!grant || now() >= grant.until || given.length !== grant.value.length || !timingSafeEqual(given, grant.value)) {
      throw new PublicError("This sign-in for the clone has ended. Make a new pairing code on the new server.", 403);
    }
  };
  const giveUp = (operation: string) => {
    if (move.target.state(operation) !== "staged") return;
    clearTimeout(timer);
    move.target.expire(operation);
    restart();
  };
  const watch = () => {
    clearTimeout(timer);
    let staged: ReturnType<typeof move.target.current>;
    // A record that can't be read holds this server for as long as it stays so.
    try { staged = move.target.current(); } catch { return; }
    if (staged?.state !== "staged") return;
    timer = setTimeout(() => {
      try { giveUp(staged.operation); } catch (error) { console.warn(`clone move: could not end a clone that is over (${(error as Error).message})`); }
    }, Math.max(0, staged.expiresAt - now()));
    timer.unref();
  };

  return {
    /** Ends a staged clone when its time is over. Called once at the start. */
    watch,
    /** Says who this server is and lets the holder of an admin's pairing code stage it. */
    open(code: string, source: string): { identity: InstallationIdentity; grant: string } {
      const said = problem();
      if (said) throw new PublicError(said, 409);
      const redeemed = pair.redeem(code, source);
      if (!redeemed.ok) throw new PublicError(redeemed.error, redeemed.status);
      pair.end(redeemed.session.id);
      if (!redeemed.session.scopes.includes("admin")) throw new PublicError("That code doesn't open this server as an admin.", 403);
      const value = randomBytes(32).toString("base64url");
      grant = { value: Buffer.from(value), until: now() + GRANT_MS };
      return { identity: move.identity(), grant: value };
    },
    /** Holds this server for one clone. Asked again for the same one, it gives the same answer. */
    async stage(given: string, operation: string, source: InstallationIdentity): Promise<CloneMessage> {
      granted(given);
      return whileIdle(async () => {
        const last = move.target.current();
        if (last?.state === "staged") {
          if (last.operation === operation && last.source.installation === source.installation && last.source.key === source.key) return move.target.staged(operation);
          throw new PublicError("The new server already waits for another clone.", 409);
        }
        // An ended clone's clean-up emptied this server, and nothing ran here since.
        if (occupied()) throw new PublicError("The new server isn't empty. A clone would replace what is on it, so choose a new one.", 409);
        await host.rest();
        granted(given);
        if (host.busy()) throw new PublicError(`The new server is still busy (${host.waitsFor().join(", ")}). Try again in a moment.`, 409);
        const staged = move.target.stage({ operation, source, expiresAt: now() + STAGE_MS, busy: () => host.busy() || occupied() });
        watch();
        return staged;
      });
    },
    /** Gives a staged clone up before the old server stopped for it. */
    release(given: string, operation: string): void {
      granted(given);
      giveUp(operation);
    },
    commit(operation: string, confirmation: unknown): void {
      const before = move.target.state(operation);
      try {
        move.target.commit(operation, confirmation);
      } finally {
        if (before === "staged" && move.target.state(operation) !== "staged") {
          clearTimeout(timer);
          if (move.target.state(operation) === "expired") restart();
        }
      }
    },
    async revoke(operation: string, request: unknown): Promise<CloneMessage> {
      return move.target.revoke(operation, request, host.drain);
    },
    /** Only the two servers know the operation. `staged` is the message that the old one needs before it may stop. */
    status(operation: string): TargetView {
      const state = move.target.state(operation);
      return state === "staged" ? { state, staged: move.target.staged(operation) } : { state };
    },
  };
}

export type CloneTarget = ReturnType<typeof createCloneTarget>;
