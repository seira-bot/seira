import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { DOCUMENT_LIMITS as L, documentSaveKey } from "../../shared/document.ts";
import { removeDeadTempFiles, retryWhileLocked, syncFolder, writeFileDurably } from "../atomic.ts";
import { createGuestChannel, guestBlock, type FromService, type GuestChannelOptions } from "./guest-channel.ts";
import { createGuestWrites } from "./guest-writes.ts";
import type { DocumentStore } from "./store.ts";

/** While this is false, no session starts and the server never dials. */
export const GUEST_EDITING = false;
/** In the data folder, and in no backup. */
export const GUEST_SESSIONS_FILE = "document-guests.json";
const AGAIN_MS = 30_000;

const hex = z.string().regex(/^[0-9a-f]{32}$/);
const savedSession = z.object({ session: hex, document: hex, documentId: z.string(), ending: z.boolean(), seq: z.number() });
const fileSchema = z.object({ version: z.literal(1), place: z.string().nullable(), sessions: z.array(savedSession) });

interface Session extends z.infer<typeof savedSession> {
  /** The newest change that went out to guests since this start. */
  shown: number;
  /** The version that went out on this connection, or null. */
  sent: number | null;
  sentAt: number;
  savedAt: number;
  editors: number;
  timer?: NodeJS.Timeout;
}

const FRESH = { shown: -1, sent: null, sentAt: Number.NEGATIVE_INFINITY, savedAt: Number.NEGATIVE_INFINITY, editors: 0 } as const;

export type GuestStart = { ok: true } | { ok: false; code: "unavailable" | "document_not_found" | "guest_limit" };
export interface GuestSessionStatus { state: "open" | "ending"; connected: boolean; editors: number }

/** Names a file on its disk, or null when the disk doesn't say when it was made. */
export const placeOfFile = ({ ino, birthtimeNs }: Pick<BigIntStats, "ino" | "birthtimeNs">): string | null => (birthtimeNs > 0n ? `${ino}-${birthtimeNs}` : null);
/** Which file documents.db is. Security: a copy of the data folder has another one. A backup that is written over the same
 * file is told by the `seq` of a session, when its document is older. Not told are a copy of the whole disk, and a backup of the
 * last seconds before a crash, whose changes were not counted here yet. */
function placeOf(dataDir: string): string | null {
  try {
    return placeOfFile(statSync(join(dataDir, "documents.db"), { bigint: true }));
  } catch {
    return null;
  }
}

/** The documents that guests can edit now, and what goes to and from them.
 * Security: a write lands only in an open session, and a session that ended never opens again. Whether a session is open is
 * decided here, whatever the service says or does not say. */
export function createGuestSessions(deps: {
  dataDir: string;
  store: Pick<DocumentStore, "get" | "summary" | "startGuests" | "resumeGuests" | "stopGuests" | "guestWrite">;
  channel: Pick<GuestChannelOptions, "origin" | "credential" | "retryMs" | "retryMaxMs" | "heartbeatMs">;
  /** A session ended without `stop`: the service ended it, or its document is gone. */
  ended?(documentId: string): void;
  on?: boolean;
  log?(line: string): void;
  now?(): number;
  versionMs?: number;
  againMs?: number;
}) {
  const on = deps.on ?? GUEST_EDITING;
  const now = deps.now ?? (() => performance.now()), versionMs = deps.versionMs ?? L.guestVersionMs, againMs = deps.againMs ?? AGAIN_MS;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const file = join(deps.dataDir, GUEST_SESSIONS_FILE);
  const sessions = new Map<string, Session>();
  const writes = createGuestWrites({ store: deps.store, now });
  let connected = false, endUnsaved = false, failing = false;
  let saveTimer: NodeJS.Timeout | undefined;

  const ofDocument = (documentId: string) => [...sessions.values()].find((one) => one.documentId === documentId && !one.ending);
  const later = (one: Session, ms: number, run: () => void) => {
    clearTimeout(one.timer);
    one.timer = setTimeout(run, ms);
    one.timer.unref();
  };

  const channel = createGuestChannel({
    ...deps.channel, log,
    message: (message) => receive(message),
    connected() {
      connected = true;
      const clear = channel.clear();
      for (const one of sessions.values()) {
        if (one.ending) sayClose(one);
        else sayOpen(one, clear);
      }
    },
    disconnected() {
      connected = false;
      for (const one of sessions.values()) one.editors = 0;
    },
  });

  /** Dials while there is a session to serve or to end. */
  const dialAsNeeded = () => {
    if (sessions.size > 0) return channel.start();
    channel.stop();
    connected = false;
  };

  function remove(): void {
    retryWhileLocked(() => rmSync(file, { force: true }));
    syncFolder(deps.dataDir);
  }
  function save(): void {
    if (sessions.size === 0) return remove();
    const kept = [...sessions.values()].map(({ session, document, documentId, ending, seq }) => ({ session, document, documentId, ending, seq }));
    writeFileDurably(file, JSON.stringify({ version: 1, place: placeOf(deps.dataDir), sessions: kept }), { mode: 0o600 });
  }
  /** Saves that a session ended. Security: when that fails, the file goes, or the next start would open the session again.
   * When that fails too, this throws, and tries again until one of them works. */
  function saveEnd(): void {
    clearTimeout(saveTimer);
    endUnsaved = true;
    saveTimer = setTimeout(saveEndQuietly, againMs);
    saveTimer.unref();
    try {
      save();
    } catch {
      remove();
      log("document guests: the open sessions could not be saved, so the next start opens none of them");
    }
    clearTimeout(saveTimer);
    endUnsaved = false;
  }
  function saveEndQuietly(): void {
    try {
      saveEnd();
    } catch {
      log("document guests: the end of a session could not be saved");
    }
  }
  function tellEnded(documentId: string): void {
    try {
      deps.ended?.(documentId);
    } catch (error) {
      log(`document guests: the end of a session could not be passed on (${error instanceof Error ? error.message : "unknown"})`);
    }
  }

  function sayClose(one: Session): void {
    channel.send({ type: "close", session: one.session });
    later(one, againMs, () => sayClose(one));
  }

  function sayOpen(one: Session, clear: boolean): void {
    one.sent = null;
    channel.send({ type: "open", session: one.session, document: one.document });
    showChange(one, clear);
  }

  /** Saves how new the document is, and sends it as it is now. Each comes later when it is too soon for it.
   * Security: the change is saved before a guest sees it, or an older backup could pass for this document. */
  function showChange(one: Session, clear = channel.clear()): void {
    if (one.ending) return;
    const again = (ms: number) => later(one, ms, () => showChange(one));
    try {
      const doc = deps.store.get(one.documentId);
      if (!doc) return;
      if (doc.seq !== one.seq) {
        const wait = one.savedAt + versionMs - now();
        if (wait > 0) return again(wait);
        saveSeq(one, doc.seq);
      }
      if (!connected || doc.seq === one.sent) return;
      const wait = clear ? one.sentAt + versionMs - now() : versionMs;
      if (wait > 0) return again(wait);
      if (channel.send({ type: "version", session: one.session, seq: doc.seq, title: doc.title, blocks: doc.blocks.map(guestBlock) })) Object.assign(one, { sent: doc.seq, shown: doc.seq, sentAt: now() });
      failing = false;
    } catch (error) {
      if (!failing) log(`document guests: a version could not be sent (${error instanceof Error ? error.message : "unknown"})`);
      failing = true;
      again(versionMs);
    }
  }

  function saveSeq(one: Session, seq: number): void {
    const before = one.seq;
    one.seq = seq;
    try {
      save();
      one.savedAt = now();
    } catch (error) {
      one.seq = before;
      throw error;
    }
  }

  function end(one: Session): void {
    deps.store.stopGuests(one.documentId);
    clearTimeout(one.timer);
    one.ending = true;
    one.editors = 0;
    sayClose(one);
    saveEnd();
  }

  function forget(one: Session): void {
    if (!one.ending) deps.store.stopGuests(one.documentId);
    clearTimeout(one.timer);
    sessions.delete(one.session);
    saveEndQuietly();
    dialAsNeeded();
  }

  function answer(message: Extract<FromService, { type: "write" }>): { seq: number } | { code: string } {
    const one = sessions.get(message.session);
    if (!one || one.ending) return { code: "guest_closed" };
    const { tab, writeId, base, ops } = message;
    const count = writeId.slice(tab.length + 1);
    if (one.shown < 0) return { code: "not_ready" };
    if (!/^\d{1,15}$/.test(count) || writeId !== documentSaveKey(tab, Number(count))) return { code: "bad_op" };
    try {
      // Security: a page that names a change it was never sent could write over that change unseen.
      const outcome = writes.write(one.documentId, { guest: message.editor, key: writeId, base: typeof base === "number" && base > one.shown ? null : base, ops });
      if (outcome.ok) return { seq: outcome.seq };
      return { code: outcome.code === "refused" ? outcome.refused[0]!.code : "guest_closed" };
    } catch (error) {
      log(`document guests: a write could not be saved (${error instanceof Error ? error.message : "unknown"})`);
      return { code: "failed" };
    }
  }

  function receive(message: FromService): void {
    if (message.type === "write") return void channel.send({ type: "result", session: message.session, writeId: message.writeId, ...answer(message) });
    const one = sessions.get(message.session);
    if (!one) return;
    if (message.type === "editors") {
      if (!one.ending) one.editors = Math.min(message.count, L.guestEditors);
      return;
    }
    const { ending, documentId } = one;
    forget(one);
    if (!ending) tellEnded(documentId);
  }

  /** Security: whatever makes this unsure answers false. */
  function opensAgain(one: z.infer<typeof savedSession>): boolean {
    try {
      return !one.ending && (deps.store.summary(one.documentId)?.seq ?? -1) >= one.seq && deps.store.resumeGuests(one.documentId);
    } catch {
      return false;
    }
  }
  function resume(): void {
    removeDeadTempFiles(deps.dataDir, [GUEST_SESSIONS_FILE]);
    let saved: z.infer<typeof fileSchema>;
    try {
      saved = fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log("document guests: the open sessions could not be read, so none of them opens");
      return;
    }
    const place = placeOf(deps.dataDir), here = place !== null && place === saved.place;
    for (const one of saved.sessions) {
      const open = here && opensAgain(one);
      sessions.set(one.session, { ...one, ending: !open, ...FRESH });
    }
    if (saved.sessions.some((one) => !one.ending && sessions.get(one.session)!.ending)) saveEndQuietly();
  }

  if (on) {
    resume();
    dialAsNeeded();
  }

  return {
    /** Turns editing on for a document. The caller checks that a person asked for it, and that this document can be shared. */
    start(documentId: string): GuestStart {
      if (!on) return { ok: false, code: "unavailable" };
      if (ofDocument(documentId)) return { ok: true };
      const doc = deps.store.summary(documentId);
      if (!doc) return { ok: false, code: "document_not_found" };
      if ([...sessions.values()].filter((one) => !one.ending).length >= L.guestDocuments) return { ok: false, code: "guest_limit" };
      const id = () => randomBytes(16).toString("hex");
      const one: Session = { session: id(), document: id(), documentId, ending: false, seq: doc.seq, ...FRESH };
      sessions.set(one.session, one);
      try {
        save();
        deps.store.startGuests(documentId);
      } catch (error) {
        sessions.delete(one.session);
        saveEndQuietly();
        throw error;
      }
      if (connected) sayOpen(one, channel.clear());
      dialAsNeeded();
      return { ok: true };
    },
    /** Stops editing at once. False when it was not on. The service hears it as soon as it can be reached. Throws when the
     * end is not saved, so that a restart could turn editing on again. A second call tries to save it again. */
    stop(documentId: string): boolean {
      const one = ofDocument(documentId);
      if (one) end(one);
      else if (endUnsaved && [...sessions.values()].some((other) => other.documentId === documentId)) saveEnd();
      else return false;
      return true;
    },
    /** The document was changed or deleted. */
    changed(documentId: string): void {
      const one = ofDocument(documentId);
      if (!one) return;
      if (deps.store.summary(documentId)) return showChange(one);
      try {
        end(one);
      } catch {
        log("document guests: the end of a session could not be saved");
      }
      tellEnded(documentId);
    },
    /** Null when no guest can edit and the service has confirmed that. */
    status(documentId: string): GuestSessionStatus | null {
      const one = ofDocument(documentId) ?? [...sessions.values()].find((other) => other.documentId === documentId);
      return one ? { state: one.ending ? "ending" : "open", connected, editors: one.editors } : null;
    },
    /** Ends the connection for a shutdown, while the store is still open. The sessions stay, and the next start goes on with them. */
    close(): void {
      for (const one of sessions.values()) {
        clearTimeout(one.timer);
        try {
          const seq = one.ending ? undefined : deps.store.summary(one.documentId)?.seq;
          if (seq !== undefined && seq !== one.seq) saveSeq(one, seq);
        } catch {
          log("document guests: the newest change of an open document could not be saved");
        }
      }
      clearTimeout(saveTimer);
      channel.stop();
      connected = false;
    },
  };
}
export type GuestSessions = ReturnType<typeof createGuestSessions>;
