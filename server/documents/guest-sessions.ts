import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { DOCUMENT_LIMITS as L, documentSaveKey } from "../../shared/document.ts";
import { removeDeadTempFiles, writeFileDurably } from "../atomic.ts";
import { createGuestChannel, guestBlock, type FromService, type GuestChannelOptions } from "./guest-channel.ts";
import { createGuestWrites } from "./guest-writes.ts";
import type { DocumentStore } from "./store.ts";

/** No service takes guests yet. While this is false, no session starts and the server never dials. */
export const GUEST_EDITING = false;
/** In the data folder, and in no backup. */
export const GUEST_SESSIONS_FILE = "document-guests.json";
const CLOSE_AGAIN_MS = 30_000;

const hex = z.string().regex(/^[0-9a-f]{32}$/);
const savedSession = z.object({ session: hex, document: hex, documentId: z.string(), ending: z.boolean() });
const fileSchema = z.object({ version: z.literal(1), place: z.string().nullable(), sessions: z.array(savedSession) });

interface Session extends z.infer<typeof savedSession> {
  /** The newest change that a guest's page can have seen. */
  shown: number;
  /** The version that went out on this connection, or null. */
  sent: number | null;
  sentAt: number;
  editors: number;
  timer?: NodeJS.Timeout;
}

export type GuestStart = { ok: true } | { ok: false; code: "unavailable" | "document_not_found" | "guest_limit" };
export interface GuestSessionStatus { state: "open" | "ending"; connected: boolean; editors: number }

/** Which file documents.db is on this disk. Security: a restore and a copy of the data folder both make a new file, so what
 * was open for the old one is not open for them. A copy of the whole disk looks the same. Null when the disk can't tell. */
function placeOf(dataDir: string): string | null {
  try {
    const { ino, birthtimeNs } = statSync(join(dataDir, "documents.db"), { bigint: true });
    return birthtimeNs > 0n ? `${ino}-${birthtimeNs}` : null;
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
  closeAgainMs?: number;
}) {
  const on = deps.on ?? GUEST_EDITING;
  const now = deps.now ?? Date.now, versionMs = deps.versionMs ?? L.guestVersionMs;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const file = join(deps.dataDir, GUEST_SESSIONS_FILE);
  const sessions = new Map<string, Session>();
  const writes = createGuestWrites({ store: deps.store, now });
  let connected = false;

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
      for (const one of sessions.values()) {
        one.sent = null;
        if (one.ending) sayClose(one);
        else {
          channel.send({ type: "open", session: one.session, document: one.document });
          sendVersion(one);
        }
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

  function save(): void {
    if (sessions.size === 0) return rmSync(file, { force: true });
    const kept = [...sessions.values()].map(({ session, document, documentId, ending }) => ({ session, document, documentId, ending }));
    writeFileDurably(file, JSON.stringify({ version: 1, place: placeOf(deps.dataDir), sessions: kept }), { mode: 0o600 });
  }
  /** Saves that a session ended. Security: when that fails, the file goes, or the next start would open the session again. */
  function saveEnd(): void {
    try {
      save();
    } catch {
      rmSync(file, { force: true });
      log("document guests: the open sessions could not be saved, so the next start opens none of them");
    }
  }

  function sayClose(one: Session): void {
    channel.send({ type: "close", session: one.session });
    later(one, deps.closeAgainMs ?? CLOSE_AGAIN_MS, () => sayClose(one));
  }

  function sendVersion(one: Session): void {
    if (!connected || one.ending) return;
    const wait = one.sentAt + versionMs - now();
    if (wait > 0) return later(one, Math.min(wait, versionMs), () => sendVersion(one));
    if (!channel.clear()) return later(one, versionMs, () => sendVersion(one));
    const doc = deps.store.get(one.documentId);
    if (!doc || doc.seq === one.sent) return;
    if (!channel.send({ type: "version", session: one.session, seq: doc.seq, title: doc.title, blocks: doc.blocks.map(guestBlock) })) return;
    one.sent = doc.seq;
    one.shown = Math.max(one.shown, doc.seq);
    one.sentAt = now();
  }

  function end(one: Session): void {
    deps.store.stopGuests(one.documentId);
    clearTimeout(one.timer);
    one.ending = true;
    one.editors = 0;
    try {
      saveEnd();
    } finally {
      sayClose(one);
    }
  }

  function forget(one: Session): void {
    if (!one.ending) deps.store.stopGuests(one.documentId);
    clearTimeout(one.timer);
    sessions.delete(one.session);
    saveEnd();
    dialAsNeeded();
  }

  function answer(message: Extract<FromService, { type: "write" }>): { seq: number } | { code: string } {
    const one = sessions.get(message.session);
    if (!one || one.ending) return { code: "guest_closed" };
    const { tab, writeId, base, ops } = message;
    const count = writeId.slice(tab.length + 1);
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
    try {
      forget(one);
    } catch {
      log("document guests: the end of a session could not be saved");
    }
    if (!ending) deps.ended?.(documentId);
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
      const open = !one.ending && here && deps.store.resumeGuests(one.documentId);
      sessions.set(one.session, { ...one, ending: !open, shown: open ? deps.store.summary(one.documentId)!.seq : 0, sent: null, sentAt: 0, editors: 0 });
    }
    if (saved.sessions.some((one) => !one.ending && sessions.get(one.session)!.ending)) saveEnd();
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
      if (!deps.store.summary(documentId)) return { ok: false, code: "document_not_found" };
      if ([...sessions.values()].filter((one) => !one.ending).length >= L.guestDocuments) return { ok: false, code: "guest_limit" };
      const id = () => randomBytes(16).toString("hex");
      const one: Session = { session: id(), document: id(), documentId, ending: false, shown: -1, sent: null, sentAt: 0, editors: 0 };
      sessions.set(one.session, one);
      try {
        save();
        deps.store.startGuests(documentId);
      } catch (error) {
        sessions.delete(one.session);
        saveEnd();
        throw error;
      }
      if (connected) {
        channel.send({ type: "open", session: one.session, document: one.document });
        sendVersion(one);
      }
      dialAsNeeded();
      return { ok: true };
    },
    /** Stops editing at once. False when it was not on. The service hears it as soon as it can be reached. */
    stop(documentId: string): boolean {
      const one = ofDocument(documentId);
      if (!one) return false;
      end(one);
      return true;
    },
    /** For the store's `onChanged`. */
    changed(documentId: string): void {
      const one = ofDocument(documentId);
      if (!one) return;
      if (deps.store.summary(documentId)) return sendVersion(one);
      try {
        end(one);
      } catch {
        log("document guests: the end of a session could not be saved");
      }
      deps.ended?.(documentId);
    },
    /** Null when no guest can edit and the service has confirmed that. */
    status(documentId: string): GuestSessionStatus | null {
      const one = ofDocument(documentId) ?? [...sessions.values()].find((other) => other.documentId === documentId);
      return one ? { state: one.ending ? "ending" : "open", connected, editors: one.editors } : null;
    },
    /** Ends the connection for a shutdown. The sessions stay, and the next start goes on with them. */
    close(): void {
      for (const one of sessions.values()) clearTimeout(one.timer);
      channel.stop();
      connected = false;
    },
  };
}
export type GuestSessions = ReturnType<typeof createGuestSessions>;
