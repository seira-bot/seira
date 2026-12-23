// One clone of this installation to another server, seen from either side. At most one of the two copies may run work:
// - a target runs work only while its durable record says `committed`, which needs the source's signed freeze and the data
//   that the source sent after it;
// - a source that froze runs work again only after the target's signed proof that it stopped for good.
// A lost reply, a timeout or an unreadable record never counts as either. Every check and its write happen in one
// synchronous step, which is the lock: one server process owns a data folder, and it creates this once.
// While this server may not work, the data folder's format marker says so too: a version without this check refuses the
// folder, and a record that is gone doesn't read as a server that never took part in a clone.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { dataFormatHeld, holdDataFormat } from "../data-format.ts";
import { serverVersion } from "../environment.ts";
import { PublicError } from "../public-error.ts";
import { type CloneMessage, type CloneMessageKind, type CloneParties, type CopyOffer, type InstallationIdentity, installationIdentity, newIdentityKey, operationId, signMessage, type SignedOffer, signOffer, usableKey, verifiedMessage, verifiedOffer } from "./messages.ts";
import { CLONE_MOVE_FILE, type CloneRecord, readCloneRecord, type SourceRecord, type TargetRecord, writeCloneRecord } from "./record.ts";

export const STAGE_MAX_MS = 24 * 60 * 60_000;
export const DRAIN_MAX_MS = 60_000;

const TEXT = {
  unreadable: "This server can't read its record of a move, so it runs nothing. Restore the record or ask for help before you continue.",
  sourceHeld: "This server is being cloned to another server. Undo the move to work here again.",
  targetHeld: "This copy isn't in use. Finish the move from the old server first.",
  ended: "This copy isn't in use. The move to it has ended.",
  otherMove: "This server already takes part in a move.",
  unknown: "This server doesn't know that move.",
  over: "That step of the move is no longer possible.",
  busy: "A bot is still working. Try again when it is done.",
  unproven: "The other server's answer doesn't belong to this move.",
  itself: "A server can't be cloned to itself.",
  movedOn: "This server was cloned on to another server. Undo that move first.",
  uncopied: "The old server's data isn't here yet.",
  expired: "This move took too long and has ended.",
  uncleaned: "An earlier clone to this server has ended, and what it copied isn't removed yet. Restart this server, then try again.",
} as const;
const refuse = (what: keyof typeof TEXT) => new PublicError(TEXT[what], 409);

/** How a server stops its own work. `idle` answers true only when it knows that nothing runs, work that outlived a
 * restart included. */
export interface CloneDrain {
  stop(): Promise<unknown>;
  idle(): Promise<boolean> | boolean;
}

export type CloneMove = ReturnType<typeof createCloneMove>;

export function createCloneMove({ dataDir, installation, now = Date.now, write = writeCloneRecord, drainMs = DRAIN_MAX_MS }: {
  dataDir: string;
  installation: string;
  now?: () => number;
  write?: typeof writeCloneRecord;
  drainMs?: number;
}) {
  const path = join(dataDir, CLONE_MOVE_FILE);
  const read = readCloneRecord(path, installation);
  let unreadable = read === "unreadable" || (read === null && dataFormatHeld(dataDir));
  let record: CloneRecord | null = read === "unreadable" ? null : read;
  let running = 0;
  let quiet: Array<() => void> = [];

  let stopped = false;
  const held: Array<{ start(): void; stop(): void }> = [];
  const settle = () => {
    if (stopped === (refusal() !== null)) return;
    stopped = !stopped;
    for (const work of held) {
      try { work[stopped ? "stop" : "start"](); } catch (error) { console.warn(`clone move: could not ${stopped ? "stop" : "start"} a schedule (${(error as Error).message})`); }
    }
  };

  const mark = (held: boolean) => holdDataFormat(dataDir, held, serverVersion());
  const markLater = (held: boolean) => {
    try { mark(held); } catch (error) { console.warn(`clone move: could not mark the data folder as ${held ? "held" : "free"} (${(error as Error).message}); the next start tries again`); }
  };

  const save = (next: CloneRecord) => {
    const holds = refusalOf(next) !== null;
    if (holds) mark(true);
    try {
      write(path, next);
    } catch (error) {
      // The new record can be in place and still not be safe on disk. Then neither the old nor the new one can be trusted.
      if (!isDeepStrictEqual(readCloneRecord(path, installation), record)) unreadable = true;
      if (holds && refusal() === null) markLater(false);
      settle();
      throw error;
    }
    record = next;
    if (!holds) markLater(false);
    settle();
  };
  const known = (): CloneRecord | null => {
    if (unreadable) throw refuse("unreadable");
    return record;
  };
  const kept = (): CloneRecord => {
    if (!known()) save({ v: 1, self: { installation, ...newIdentityKey() }, source: null, target: null, ended: [], used: [] });
    return record!;
  };
  const self = (): InstallationIdentity => {
    const { installation: id, key } = kept().self;
    return { installation: id, key };
  };
  const setSource = (source: SourceRecord) => save({ ...kept(), source, used: withId(source.operation) });
  const setTarget = (target: TargetRecord) => save({ ...kept(), target, used: withId(target.operation) });
  const withId = (operation: string) => (kept().used.includes(operation) ? kept().used : [...kept().used, operation]);
  const sourceOf = (operation: string): SourceRecord => {
    const source = known()?.source;
    if (source?.operation !== operation) throw refuse("unknown");
    return source;
  };
  const targetOf = (operation: string): TargetRecord => {
    const target = known()?.target;
    if (target?.operation !== operation) throw refuse("unknown");
    return target;
  };
  const partiesOf = ({ operation, source, target }: SourceRecord | TargetRecord) => ({ operation, source, target });
  const placeOf = (source: SourceRecord) => ({ ...partiesOf(source), ...(source.address === undefined ? {} : { address: source.address }) });
  const other = (value: InstallationIdentity): InstallationIdentity => {
    const read = installationIdentity.safeParse(value);
    if (!read.success || !usableKey(read.data.key)) throw refuse("unproven");
    if (read.data.installation === self().installation || read.data.key === self().key) throw refuse("itself");
    return read.data;
  };
  const freshId = (operation: string) => {
    if (!operationId.safeParse(operation).success || kept().used.includes(operation)) throw refuse("over");
  };

  const sourceRuns = (of = record) => !of?.source || ["reserved", "cancelled", "resumed"].includes(of.source.state);
  const targetRuns = (of = record) => !of?.target || of.target.state === "committed";
  const refusalOf = (of: CloneRecord | null): string | null => {
    if (!targetRuns(of)) return of?.target?.state === "staged" ? TEXT.targetHeld : TEXT.ended;
    return sourceRuns(of) ? null : TEXT.sourceHeld;
  };
  const refusal = (): string | null => unreadable ? TEXT.unreadable : refusalOf(record);

  stopped = refusal() !== null;
  markLater(stopped);

  const signed = (kind: CloneMessageKind, parties: CloneParties, freeze: string | null) => signMessage(kind, parties, freeze, kept().self.secret);
  const untilQuiet = () => running === 0 ? Promise.resolve() : new Promise<void>((done, fail) => {
    const late = setTimeout(() => {
      quiet = quiet.filter((one) => one !== ended);
      fail(refuse("busy"));
    }, drainMs);
    const ended = () => { clearTimeout(late); done(); };
    quiet.push(ended);
  });
  async function drain({ stop, idle }: CloneDrain): Promise<void> {
    await stop();
    await untilQuiet();
    if ((await idle()) !== true) throw refuse("busy");
  }
  async function finishRevoking(operation: string, host: CloneDrain): Promise<CloneMessage> {
    await drain(host);
    const target = targetOf(operation);
    if (target.state === "revoking") setTarget({ ...partiesOf(target), state: "revoked", freeze: target.freeze });
    else if (target.state !== "revoked") throw refuse("over");
    return signed("stopped", partiesOf(target), target.freeze);
  }

  const counted = (): () => void => {
    running += 1;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      running -= 1;
      if (running === 0) {
        const waiting = quiet;
        quiet = [];
        for (const done of waiting) done();
      }
    };
  };

  return {
    /** Who this installation is, for the other side to pin over a connection the owner signed in to. */
    identity: self,
    refusal,
    /** Starts it now if this server may run work, and each time it may again; stops it whenever it may not. */
    whileFree(start: () => void, stop: () => void): void {
      held.push({ start, stop });
      if (!stopped) start();
    },
    /** Counts one piece of work from its admission to its end. Throws when it may not start; the returned call ends it. */
    enter(): () => void {
      const said = refusal();
      if (said) throw Object.assign(new PublicError(said, 409), { code: "moved" });
      return counted();
    },
    /** Counts one piece of work that runs already, whether it may or not. The returned call ends it. */
    already: counted,
    held: () => refusal() !== null,
    /** How many pieces of work are counted now. */
    working: () => running,
    /** What to finish after a restart, before this server takes any work. */
    unfinished(): { operation: string; step: "revoking" } | { operation: string; step: "resuming"; automations: readonly string[] } | null {
      if (record?.target?.state === "revoking") return { operation: record.target.operation, step: "revoking" };
      if (record?.source?.state === "resuming") return { operation: record.source.operation, step: "resuming", automations: record.source.automations };
      return null;
    },

    source: {
      state: (operation: string) => sourceOf(operation).state,
      /** The last clone of this server, ended or not. */
      current: (): Readonly<SourceRecord> | null => known()?.source ?? null,
      /** Takes the one pending clone this server may have, for one verified target. */
      reserve(target: InstallationIdentity, address?: string): { operation: string; source: InstallationIdentity } {
        if (!targetRuns() || !["cancelled", "resumed", undefined].includes(kept().source?.state)) throw refuse("otherMove");
        const operation = randomUUID();
        setSource({ operation, source: self(), target: other(target), state: "reserved", ...(address === undefined ? {} : { address }) });
        return { operation, source: self() };
      },
      /** Ends a clone that never froze this server, and answers the signed word for the target that it may go. A freeze
       * ends only with `resume`. */
      cancel(operation: string): CloneMessage {
        const source = sourceOf(operation);
        if (source.state === "reserved") setSource({ ...placeOf(source), state: "cancelled" });
        else if (source.state !== "cancelled") throw refuse("over");
        return signed("cancel", partiesOf(source), null);
      },
      /** Stops this server for the clone and answers the signed confirmation that lets the target start. It needs the
       * target's `staged` message: a target that never staged could not prove later that it stopped. `busy` and
       * `automations` answer at once, so nothing starts between the check and the write. */
      freeze(operation: string, { staged, busy, automations }: { staged: unknown; busy(): boolean; automations(): string[] }): CloneMessage {
        const source = sourceOf(operation);
        if (source.state === "reserved") {
          if (!targetRuns()) throw refuse("over");
          if (!verifiedMessage("staged", partiesOf(source), staged)) throw refuse("unproven");
          if (running > 0 || busy() !== false) throw refuse("busy");
          setSource({ ...placeOf(source), state: "frozen", freeze: randomUUID(), automations: automations() });
        }
        return this.confirmation(operation);
      },
      /** The confirmation of a freeze again. The target may start on it, so it goes out only once the data is there, and
       * never after the owner asked for the undo. */
      confirmation(operation: string): CloneMessage {
        const source = sourceOf(operation);
        if (source.state !== "frozen" || source.undoing) throw refuse("over");
        return signed("frozen", partiesOf(source), source.freeze);
      },
      /** What this stopped server sends as its data, for the target alone. */
      offer(operation: string, offer: CopyOffer): SignedOffer {
        const source = sourceOf(operation);
        if (source.state !== "frozen" || source.undoing) throw refuse("over");
        return signOffer(partiesOf(source), source.freeze, offer, kept().self.secret);
      },
      /** Keeps what the copy needs to know after a restart. */
      note(operation: string, { committed, leaveOut }: { committed?: true; leaveOut?: boolean }): void {
        const source = sourceOf(operation);
        if (source.state !== "frozen") throw refuse("over");
        const next = { ...source, ...(committed ? { committed } : {}), ...(leaveOut === undefined ? {} : { leaveOut: leaveOut || undefined }) };
        if (next.committed !== source.committed || next.leaveOut !== source.leaveOut) setSource(next);
      },
      /** The signed request that the target stops for good. This server stays frozen. */
      undo(operation: string): CloneMessage {
        const source = sourceOf(operation);
        if (source.state !== "frozen") throw refuse("over");
        if (!source.undoing) setSource({ ...source, undoing: true });
        return signed("undo", partiesOf(source), source.freeze);
      },
      /** Takes the target's proof and answers the automations that were on at the freeze. This server runs nothing until
       * `resumed` says that they are back. */
      resume(operation: string, proof: unknown): readonly string[] {
        const source = sourceOf(operation);
        if (source.state !== "frozen" && source.state !== "resuming") throw refuse("over");
        if (verifiedMessage("stopped", partiesOf(source), proof)?.freeze !== source.freeze) throw refuse("unproven");
        if (source.state === "frozen") setSource({ ...placeOf(source), state: "resuming", freeze: source.freeze, automations: source.automations });
        return source.automations;
      },
      resumed(operation: string): void {
        const source = sourceOf(operation);
        if (source.state === "resumed") return;
        if (source.state !== "resuming") throw refuse("over");
        setSource({ ...placeOf(source), state: "resumed", freeze: source.freeze });
      },
    },

    target: {
      state: (operation: string) => targetOf(operation).state,
      /** The last clone to this server, ended or not. */
      current: (): Readonly<TargetRecord> | null => known()?.target ?? null,
      /** Holds this new server for one clone. It runs nothing from here until `commit`. */
      stage({ operation, source, expiresAt, busy }: { operation: string; source: InstallationIdentity; expiresAt: number; busy(): boolean }): CloneMessage {
        if (!["cancelled", undefined].includes(kept().source?.state) || !["expired", undefined].includes(kept().target?.state)) throw refuse("otherMove");
        const past = kept().target;
        if (past?.state === "expired" && !past.cleaned) throw refuse("uncleaned");
        freshId(operation);
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now() || expiresAt > now() + STAGE_MAX_MS) throw refuse("over");
        if (running > 0 || busy() !== false) throw refuse("busy");
        const target: TargetRecord = { operation, source: other(source), target: self(), state: "staged", expiresAt };
        save({ ...kept(), target, ended: past ? [...kept().ended, partiesOf(past)] : kept().ended, used: withId(operation) });
        return signed("staged", partiesOf(target), null);
      },
      /** The `staged` message again, after its first answer was lost. */
      staged(operation: string): CloneMessage {
        const target = targetOf(operation);
        if (target.state !== "staged") throw refuse("over");
        return signed("staged", partiesOf(target), null);
      },
      /** The source's signed word for the data that it sends. */
      offered(operation: string, offer: unknown): SignedOffer {
        const target = targetOf(operation);
        const read = verifiedOffer(partiesOf(target), offer);
        if (!read) throw refuse("unproven");
        if (target.state !== "staged") throw refuse(target.state === "expired" ? "expired" : "over");
        return read;
      },
      /** Notes which restore puts the source's data here, before that restore may run. */
      copying(operation: string, copy: { restore: string; freeze: string }): void {
        const target = targetOf(operation);
        if (target.state !== "staged") throw refuse(target.state === "expired" ? "expired" : "over");
        setTarget({ ...target, copy });
      },
      /** Lets this server work, once, on the source's signed freeze. `restored` tells whether a restore's data is what
       * this server runs on: without the data from after that freeze it would start as another, empty server. */
      commit(operation: string, confirmation: unknown, restored: (restore: string) => boolean): void {
        const target = targetOf(operation);
        const freeze = verifiedMessage("frozen", partiesOf(target), confirmation)?.freeze;
        if (!freeze) throw refuse("unproven");
        if (target.state === "committed" && target.freeze === freeze) return;
        if (target.state !== "staged") throw refuse(target.state === "expired" ? "expired" : "over");
        if (now() >= target.expiresAt) {
          setTarget({ ...partiesOf(target), state: "expired" });
          throw refuse("expired");
        }
        if (target.copy?.freeze !== freeze || !restored(target.copy.restore)) throw refuse("uncopied");
        setTarget({ ...partiesOf(target), state: "committed", freeze });
      },
      /** Ends a staged clone, due or given up. True only when it ended this way: that alone allows deleting what the
       * attempt made. */
      expire(operation: string): boolean {
        const target = targetOf(operation);
        if (target.state === "staged") setTarget({ ...partiesOf(target), state: "expired" });
        return target.state === "staged" || target.state === "expired";
      },
      /** Ends a staged clone on the source's signed word that it gave the clone up. */
      cancel(operation: string, given: unknown): void {
        if (!verifiedMessage("cancel", partiesOf(targetOf(operation)), given)) throw refuse("unproven");
        this.expire(operation);
      },
      /** Stops this server for good on the source's signed request, and answers the proof once nothing runs. Deletes
       * nothing. A server that was itself cloned on refuses, because the newer copy may be the one that runs. */
      async revoke(operation: string, request: unknown, host: CloneDrain): Promise<CloneMessage> {
        const past = known()?.ended.find((one) => one.operation === operation);
        if (past) {
          const asked = verifiedMessage("undo", past, request);
          if (!asked) throw refuse("unproven");
          return signed("stopped", past, asked.freeze);
        }
        let target = targetOf(operation);
        const freeze = verifiedMessage("undo", partiesOf(target), request)?.freeze;
        if (!freeze || ("freeze" in target && target.freeze !== freeze)) throw refuse("unproven");
        if (target.state === "staged") {
          // It never ran, so nothing here is worth keeping: as an ended clone it is cleaned up and can be used again.
          this.expire(operation);
          target = targetOf(operation);
        }
        if (target.state === "expired") {
          await drain(host);
          if (targetOf(operation).state !== "expired") throw refuse("over");
          return signed("stopped", partiesOf(target), freeze);
        }
        if (target.state === "committed") {
          if (!sourceRuns()) throw refuse("movedOn");
          setTarget({ ...partiesOf(target), state: "revoking", freeze });
        }
        return finishRevoking(operation, host);
      },
      /** Goes on with a revocation that a restart cut off. */
      finishRevoking: (operation: string, host: CloneDrain) => finishRevoking(operation, host),
    },
  };
}
