// The new server's side of the copy. The old server, stopped by then, says with its signature what it sends; this server
// takes the file in parts, checks it and restores it at a restart. What it holds until then is in memory only, so a
// restart in the middle starts the copy again.
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, mkdirSync, rmSync, statfsSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { isPublicError, PublicError } from "../public-error.ts";
import { commitPendingWorkspaceRestore, MAX_WORKSPACE_BACKUP_UPLOAD_BYTES, removeWorkspaceBackupJob, stageWorkspaceBackup } from "../workspace-backup.ts";
import { claimedTarBytes } from "../workspace-backup-codec.ts";
import { unpackSpaceNeeded } from "../workspace-backup-space.ts";
import type { CloneMove } from "./clone-move.ts";
import type { CopyOffer } from "./messages.ts";
import { reasonFor } from "./reason.ts";

/** One part of the file; what a proxy takes in one request is often less. */
export const MAX_PART_BYTES = 8 * 1024 ** 2;
/** The file, its plain text and the restored files lie side by side for a while. A compressed file needs more, which its start tells. */
const ROOM_FACTOR = 3;
const MARGIN_BYTES = 512 * 1024 ** 2;
/** The part of the file that tells its unpacked size. */
const HEADER_BYTES = 27;

/** The old server takes it as no answer yet, and asks again. */
const LATER = 503;
const PLACE_TRIES = 120;
const PLACE_WAIT_MS = 500;

const TEXT = {
  other: "The new server doesn't wait for this data.",
  busy: "The new server is still at work on the last part.",
  step: "The copy is out of step.",
  byHand: "The new server ends this clone at its next start. Restart it by hand, then undo again.",
  hash: "The data that arrived isn't what the old server sent. Confirm the clone again to copy it once more.",
  failed: "The new server couldn't put the copied data in place. Look for a full disk there, then confirm the clone again.",
} as const;

/** `none`: nothing of this clone is here, or a restart lost it. `restarting`: the data goes in at the next start. */
export type CopyStep = "none" | "receiving" | "checking" | "restarting" | "done" | "failed";
export interface CopyView {
  step: CopyStep;
  received?: number;
  problem?: string;
}

export interface IncomingCopyDeps {
  dataDir: string;
  version: string;
  move: Pick<CloneMove, "target">;
  /** The last restore that this server started with. */
  restored(): string | null;
  /** Runs `work` while nothing else reads or writes the workspace, and keeps it so until the restart. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  restart(): void;
  freeBytes?: (directory: string) => number;
  log?: (line: string) => void;
}

const freeOn = (directory: string): number => { const { bavail, bsize } = statfsSync(directory); return Number(bavail) * Number(bsize); };

export function createIncomingCopy({ dataDir, version, move, restored, exclusive, restart, freeBytes = freeOn, log = console.warn }: IncomingCopyDeps) {
  type Copy = { operation: string; freeze: string; offer: CopyOffer; file: string; received: number; busy: boolean; roomChecked?: true; step: "receiving" | "checking" | "restarting" | "failed"; problem?: string };
  let copy: Copy | null = null;

  const here = (operation: string) => {
    const target = move.target.current();
    return target?.operation === operation && target.state === "staged" && target.copy !== undefined && restored() === target.copy.restore;
  };
  const view = (operation: string): CopyView => {
    if (here(operation)) return { step: "done" };
    if (copy?.operation !== operation) return { step: "none" };
    return { step: copy.step, received: copy.received, ...(copy.problem ? { problem: copy.problem } : {}) };
  };
  function fileFor(operation: string): string {
    let folder = dataDir;
    for (const name of [".backups", "uploads"]) {
      folder = join(folder, name);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (!lstatSync(folder).isDirectory()) throw new Error("the folder for backups is a link");
    }
    // An operation's id has the shape of an upload's, so what a crash leaves goes with the other left uploads.
    return join(folder, `${operation}.seirabackup`);
  }
  const drop = (file: string) => rmSync(file, { force: true });
  const tooFull = (needed: number): string | null => freeBytes(dataDir) >= needed ? null
    : `The new server's disk is too full: the copy needs about ${Math.ceil(needed / 1024 ** 3)} GB of free space there.`;
  /** Once, when the start of the file is here: a compressed copy that cannot be unpacked stops before the rest of it arrives. */
  function checkRoom(taken: Copy): void {
    if (taken.roomChecked || taken.received < Math.min(HEADER_BYTES, taken.offer.bytes)) return;
    taken.roomChecked = true;
    const { bytes } = taken.offer, tarBytes = claimedTarBytes(taken.file);
    const problem = tarBytes === null ? null : tooFull(bytes - taken.received + bytes + unpackSpaceNeeded(bytes, tarBytes) + MARGIN_BYTES);
    if (!problem) return;
    drop(taken.file);
    taken.step = "failed";
    taken.problem = problem;
    log("clone move: the disk is too full for the copy");
  }

  async function install(taken: Copy): Promise<void> {
    try {
      const hash = createHash("sha256");
      for await (const block of createReadStream(taken.file)) hash.update(block as Buffer);
      if (hash.digest("hex") !== taken.offer.sha256) throw new PublicError(TEXT.hash, 422);
      const { id } = await stageWorkspaceBackup(dataDir, taken.file, { password: taken.offer.password, currentAppVersion: version });
      drop(taken.file);
      try {
        const place = async () => {
          // The record first: data that it doesn't name counts as not here. It refuses once the clone has ended.
          move.target.copying(taken.operation, { restore: id, freeze: taken.freeze });
          commitPendingWorkspaceRestore(dataDir, id);
        };
        for (let tries = 1; ; tries += 1) {
          try { await exclusive(place); break; } catch (error) {
            // An open page of this server asks it something every few seconds.
            if ((error as { status?: number }).status !== 409 || tries >= PLACE_TRIES || move.target.state(taken.operation) !== "staged") throw error;
          }
          await new Promise<void>((done) => { setTimeout(done, PLACE_WAIT_MS); });
        }
      } catch (error) {
        removeWorkspaceBackupJob(dataDir, id);
        throw error;
      }
      taken.step = "restarting";
      restart();
    } catch (error) {
      drop(taken.file);
      taken.step = "failed";
      taken.problem = isPublicError(error) ? error.message : TEXT.failed;
      log(`clone move: could not take in the data (${reasonFor(error)})`);
    }
  }

  return {
    view,
    /** Why this server can't come to rest before its next start, or null: a restore that waits for it keeps all else out. */
    heldUp: (operation: string): string | null => copy?.operation === operation && copy.step === "restarting" ? TEXT.byHand : null,
    /** This clone's data is here, from after the old server's last word. */
    here,
    /** Takes the old server's word for what it sends next. The same offer again changes nothing; another one starts over. */
    offer(operation: string, signed: unknown): CopyView {
      const { freeze, offer } = move.target.offered(operation, signed);
      if (here(operation)) return view(operation);
      if (copy && (copy.busy || copy.step === "checking" || copy.step === "restarting")) {
        if (copy.operation === operation && copy.offer.token === offer.token) return view(operation);
        throw new PublicError(TEXT.busy, LATER);
      }
      if (copy?.operation === operation && copy.offer.token === offer.token && copy.step === "receiving") return view(operation);
      if (offer.bytes > MAX_WORKSPACE_BACKUP_UPLOAD_BYTES) throw new PublicError("The old server's data is too large to copy.", 413);
      if (copy) drop(copy.file);
      copy = null;
      const file = fileFor(operation);
      drop(file);
      const problem = tooFull(offer.bytes * ROOM_FACTOR + MARGIN_BYTES);
      if (problem) throw new PublicError(problem, 409);
      writeFileSync(file, "", { flag: "wx", mode: 0o600 });
      copy = { operation, freeze, offer, file, received: 0, busy: false, step: "receiving" };
      return view(operation);
    },
    /** Adds one part. Only the holder of the offer's token sends any, and nothing of it is read before that is known. */
    async part(operation: string, token: string, offset: number, body: Readable): Promise<CopyView> {
      const taken = copy, given = Buffer.from(token), wanted = Buffer.from(taken?.offer.token ?? "");
      if (!taken || taken.operation !== operation || given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw new PublicError(TEXT.other, 403);
      if (move.target.state(operation) !== "staged") throw new PublicError(TEXT.other, 409);
      if (taken.busy) throw new PublicError(TEXT.busy, LATER);
      if (taken.step !== "receiving" || offset !== taken.received) throw new PublicError(TEXT.step, 409);
      taken.busy = true;
      let bytes = 0;
      const most = Math.min(MAX_PART_BYTES, taken.offer.bytes - offset);
      const limit = new Transform({ transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        done(bytes > most ? new PublicError(TEXT.step, 409) : null, chunk);
      } });
      try {
        await pipeline(body.iterator({ destroyOnReturn: false }), limit, createWriteStream(taken.file, { flags: "r+", start: offset }));
        taken.received = offset + bytes;
      } catch (error) {
        // The next part writes over whatever this one left.
        try { truncateSync(taken.file, offset); } catch {}
        throw error;
      } finally { taken.busy = false; }
      if (copy === taken) checkRoom(taken);
      return view(operation);
    },
    /** Checks the whole file and puts it in place, which outlasts the request. */
    install(operation: string, signed: unknown): CopyView {
      const { offer } = move.target.offered(operation, signed);
      if (here(operation)) return view(operation);
      if (copy?.operation !== operation || copy.offer.token !== offer.token) throw new PublicError(TEXT.other, 409);
      if (copy.step === "receiving") {
        if (copy.busy || copy.received !== offer.bytes) throw new PublicError(TEXT.step, 409);
        copy.step = "checking";
        void install(copy);
      }
      return view(operation);
    },
  };
}

export type IncomingCopy = ReturnType<typeof createIncomingCopy>;
