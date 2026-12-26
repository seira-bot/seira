import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { GUEST_EDITING, type GuestSessionStatus, type SecretFinding } from "../../shared/document-guests.ts";
import { DOCUMENT_LIMITS as L, documentSaveKey, type DocumentBlock, type DocumentState } from "../../shared/document.ts";
import { removeDeadTempFiles, retryWhileLocked, syncFolder, writeFileDurably } from "../atomic.ts";
import { createGuestChannel, guestBlock, type FromService, type GuestChannelOptions } from "./guest-channel.ts";
import { createGuestWrites } from "./guest-writes.ts";
import { newSecrets, newTo, type RunSecretCheck } from "./secret-check-job.ts";
import { typedTexts, type GuestsKnow } from "./secret-check.ts";
import type { DocumentStore } from "./store.ts";

/** In the data folder, and in no backup. */
export const GUEST_SESSIONS_FILE = "document-guests.json";
const AGAIN_MS = 30_000;
/** What one answer names of what a check found. The rest comes after these are gone or allowed. */
const FOUND_SHOWN = 50;

const hex = z.string().regex(/^[0-9a-f]{32}$/);
const savedSession = z.object({ session: hex, document: hex, documentId: z.string(), ending: z.boolean(), seq: z.number(),
  /** The newest change whose text may go to guests, and prints of the texts that the person allowed. */
  cleared: z.number(), allowed: z.array(z.string()) });
const fileSchema = z.object({ version: z.literal(1), place: z.string().nullable(), sessions: z.array(savedSession) });

interface Session extends z.infer<typeof savedSession> {
  /** The newest change that went out to guests since this start. */
  shown: number;
  /** The version that went out on this connection, or null. */
  sent: number | null;
  sentAt: number;
  savedAt: number;
  editors: number;
  /** The document at change `cleared`. */
  known: GuestsKnow;
  /** Blocks as guests wrote them after that change. */
  guestBlocks: DocumentBlock[];
  /** Of each block, the texts it started with or that the owner last gave it, once they may go to guests. */
  ownerTexts: OwnerTexts;
  checking: boolean;
  /** A change of the owner's that waits for them. No version goes out, and no guest can write. */
  held: { seq: number; found: SecretFinding[]; failed: boolean } | null;
  timer?: NodeJS.Timeout;
}

const FRESH = { shown: -1, sent: null, sentAt: Number.NEGATIVE_INFINITY, savedAt: Number.NEGATIVE_INFINITY, editors: 0, checking: false, held: null } as const;

export type GuestStart =
  | { ok: true }
  /** `document_changed`: it is not the version that the person saw. `cancelled`: it was stopped meanwhile, or the person
   * may not start it any more. */
  | { ok: false; code: "unavailable" | "document_not_found" | "guest_limit" | "document_changed" | "cancelled" | "check_failed" }
  | { ok: false; code: "secrets"; found: SecretFinding[]; more: number };
type OwnerTexts = ReadonlyMap<string, string>;
const textsOf = (block: DocumentBlock) => JSON.stringify(typedTexts(block));
const byGuest = (block: DocumentBlock) => block.by.kind === "guest";
/** The document that editing starts with counts as the owner's, who was asked about all of it. */
const startTexts = (blocks: readonly DocumentBlock[]): OwnerTexts => new Map(blocks.map((block) => [block.id, textsOf(block)]));
const ownerTexts = (blocks: readonly DocumentBlock[], before: OwnerTexts): OwnerTexts =>
  new Map(blocks.flatMap((block): Array<[string, string]> => {
    const texts = byGuest(block) ? before.get(block.id) : textsOf(block);
    return texts === undefined ? [] : [[block.id, texts]];
  }));
const NOTHING: GuestsKnow = { title: "", blocks: [] };
/** The guest's write that made `doc` may not be in `guestBlocks` yet. */
const guestsKnow = (one: Session, doc: DocumentState): GuestsKnow =>
  ({ title: one.known.title, blocks: [...one.known.blocks, ...one.guestBlocks, ...doc.blocks.filter((block) => byGuest(block) && block.seq > one.cleared)] });
const foundShown = (found: readonly SecretFinding[]) => ({ found: found.slice(0, FOUND_SHOWN), more: Math.max(0, found.length - FOUND_SHOWN) });
/** Names an allowed text in the file, which so holds no secret itself. */
const print = (session: string, text: string) => createHash("sha256").update(`${session}\n${text}`).digest("hex");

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
  store: Pick<DocumentStore, "get" | "summary" | "startGuests" | "resumeGuests" | "stopGuests" | "guestWrite" | "versionBeforeGuests">;
  channel: Pick<GuestChannelOptions, "origin" | "credential" | "retryMs" | "retryMaxMs" | "heartbeatMs">;
  /** A session ended without `stop`: the service ended it, or its document is gone. */
  ended?(documentId: string): void;
  /** A change of the owner's waits for them, or no longer does. `status` says which. */
  held?(documentId: string): void;
  check?: RunSecretCheck;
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
  const starts = new Set<{ documentId: string; cancelled: boolean }>();
  const writes = createGuestWrites({ store: deps.store, now });
  let connected = false, endUnsaved = false, failing = false, uncheckable = false, closed = false;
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
    const kept = [...sessions.values()].map(({ session, document, documentId, ending, seq, cleared, allowed }) => ({ session, document, documentId, ending, seq, cleared, allowed }));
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
  function tell(what: string, listener: ((documentId: string) => void) | undefined, documentId: string): void {
    try {
      listener?.(documentId);
    } catch (error) {
      log(`document guests: ${what} could not be passed on (${error instanceof Error ? error.message : "unknown"})`);
    }
  }
  const tellEnded = (documentId: string) => tell("the end of a session", deps.ended, documentId);

  function sayClose(one: Session): void {
    channel.send({ type: "close", session: one.session });
    later(one, againMs, () => sayClose(one));
  }

  function sayOpen(one: Session, clear: boolean): void {
    one.sent = null;
    channel.send({ type: "open", session: one.session, document: one.document });
    showChange(one, clear);
  }

  /** Saves how new the document is, and sends it as it is now, once its text may go out. Each comes later when it is too
   * soon for it. Security: the change is saved before a guest sees it, or an older backup could pass for this document. */
  function showChange(one: Session, clear = channel.clear()): void {
    if (closed || one.ending) return;
    orAgain(one, () => {
      const doc = deps.store.get(one.documentId);
      if (!doc) return;
      if (doc.seq !== one.seq) {
        const wait = one.savedAt + versionMs - now();
        if (wait > 0) return later(one, wait, () => showChange(one));
        saveSeq(one, doc.seq);
      }
      if (one.checking) return;
      // Security: what guests wrote is left out, however old it is. Next to the owner's text it could make that look like a
      // secret, and so hold every version or test a guess. A block that a guest only moved or ticked still counts: a private
      // key can run over blocks.
      const owned = { title: doc.title, blocks: doc.blocks.filter((block) => !byGuest(block) || one.ownerTexts.get(block.id) === textsOf(block)) };
      const know = guestsKnow(one, doc), where = newTo(know, owned);
      if (where.length === 0) {
        clearChange(one, doc);
        send(one, doc, clear);
      } else if (one.held?.seq !== doc.seq) void check(one, doc, know, owned, where);
    });
  }

  function orAgain(one: Session, run: () => void): void {
    try {
      run();
      failing = false;
    } catch (error) {
      if (!failing) log(`document guests: a version could not be sent (${error instanceof Error ? error.message : "unknown"})`);
      failing = true;
      later(one, versionMs, () => showChange(one));
    }
  }

  function hold(one: Session, held: Session["held"]): void {
    if (!one.held && !held) return;
    one.held = held;
    tell("a held version", deps.held, one.documentId);
  }

  function clearChange(one: Session, doc: DocumentState): void {
    hold(one, null);
    if (doc.seq === one.cleared) return;
    one.cleared = doc.seq;
    one.known = doc;
    one.ownerTexts = ownerTexts(doc.blocks, one.ownerTexts);
    one.guestBlocks = one.guestBlocks.filter((block) => block.seq > doc.seq);
  }

  function send(one: Session, doc: DocumentState, clear: boolean): void {
    if (!connected || doc.seq === one.sent) return;
    const wait = clear ? one.sentAt + versionMs - now() : versionMs;
    if (wait > 0) return later(one, wait, () => showChange(one));
    if (channel.send({ type: "version", session: one.session, seq: doc.seq, title: doc.title, blocks: doc.blocks.map(guestBlock) })) Object.assign(one, { sent: doc.seq, shown: doc.seq, sentAt: now() });
  }

  /** Looks for secrets in what the owner changed, and sends that version or holds it. Security: a check that fails holds it too. */
  async function check(one: Session, doc: DocumentState, know: GuestsKnow, owned: GuestsKnow, where: ReadonlyArray<string | null>): Promise<void> {
    one.checking = true;
    let found: SecretFinding[] | null = null;
    try {
      found = await newSecrets(know, owned, where, deps.check);
      uncheckable = false;
    } catch (error) {
      if (!uncheckable) log(`document guests: a version could not be checked (${error instanceof Error ? error.message : "unknown"})`);
      uncheckable = true;
    }
    one.checking = false;
    if (closed || one.ending || !sessions.has(one.session)) return;
    const waits = found?.filter(({ text }) => !one.allowed.includes(print(one.session, text)));
    if (waits?.length !== 0) hold(one, { seq: waits ? doc.seq : -1, found: waits ?? [], failed: !waits });
    if (!waits) return later(one, againMs, () => showChange(one));
    orAgain(one, () => {
      if (waits.length === 0) {
        clearChange(one, doc);
        send(one, doc, channel.clear());
      }
      showChange(one);
    });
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
    // Security: the same answer to every write, before anything is read of it, or a guest could learn what is held.
    if (one.held) return { code: "on_hold" };
    const { tab, writeId, base, ops } = message;
    const count = writeId.slice(tab.length + 1);
    if (one.shown < 0) return { code: "not_ready" };
    if (!/^\d{1,15}$/.test(count) || writeId !== documentSaveKey(tab, Number(count))) return { code: "bad_op" };
    try {
      // Security: a page that names a change it was never sent could write over that change unseen.
      const outcome = writes.write(one.documentId, { guest: message.editor, key: writeId, base: typeof base === "number" && base > one.shown ? null : base, ops });
      if (outcome.ok) {
        one.guestBlocks.push(...outcome.state.blocks.filter((block) => block.seq === outcome.seq && block.seq > one.cleared));
        return { seq: outcome.seq };
      }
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

  /** What guests know of the document, for a session that goes on, or null when it doesn't. Security: whatever makes this
   * unsure answers null. */
  function opensAgain(one: z.infer<typeof savedSession>): Pick<Session, "known" | "guestBlocks" | "ownerTexts"> | null {
    try {
      const doc = one.ending ? null : deps.store.get(one.documentId), first = deps.store.versionBeforeGuests(one.documentId);
      if (!doc || !first || doc.seq < one.seq || !deps.store.resumeGuests(one.documentId)) return null;
      // Of a block that changed since, the text that guests know is gone, unless editing started with it.
      const known = { title: first.title, blocks: [...doc.blocks.filter((block) => block.seq <= one.cleared), ...first.blocks] };
      const guestBlocks = doc.blocks.filter((block) => block.seq > one.cleared && byGuest(block));
      return { known, guestBlocks, ownerTexts: ownerTexts(doc.blocks.filter((block) => byGuest(block) || block.seq <= one.cleared), startTexts(first.blocks)) };
    } catch {
      return null;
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
      const open = here ? opensAgain(one) : null;
      sessions.set(one.session, { ...one, ending: !open, ...FRESH, ...(open ?? { known: NOTHING, guestBlocks: [], ownerTexts: new Map() }) });
    }
    if (saved.sessions.some((one) => !one.ending && sessions.get(one.session)!.ending)) saveEndQuietly();
  }

  if (on) {
    resume();
    dialAsNeeded();
  }

  /** Why editing can't start for the document as the person saw it, or that it is on already. Null when it can start. */
  function startAnswer(documentId: string, seq: number): GuestStart | null {
    if (ofDocument(documentId)) return { ok: true };
    const doc = deps.store.summary(documentId);
    if (!doc) return { ok: false, code: "document_not_found" };
    if (doc.seq !== seq) return { ok: false, code: "document_changed" };
    return [...sessions.values()].filter((one) => !one.ending).length >= L.guestDocuments ? { ok: false, code: "guest_limit" } : null;
  }

  return {
    /** Turns editing on for a document as the person saw it, at change `seq`, unless it holds what looks like a password or
     * key and is not in `allow`. The caller checks that a person asked for it, and that this document can be shared.
     * Security: the check takes time, so `may` is asked again right before editing starts. */
    async start(documentId: string, input: { seq: number; allow?: readonly string[]; may(): boolean }): Promise<GuestStart> {
      if (!on || closed) return { ok: false, code: "unavailable" };
      const early = startAnswer(documentId, input.seq);
      if (early) return early;
      const doc = deps.store.get(documentId)!, start = { documentId, cancelled: false };
      let found: SecretFinding[];
      starts.add(start);
      try {
        found = await newSecrets(NOTHING, doc, [null, ...doc.blocks.map((block) => block.id)], deps.check);
      } catch (error) {
        log(`document guests: a document could not be checked (${error instanceof Error ? error.message : "unknown"})`);
        return { ok: false, code: "check_failed" };
      } finally {
        starts.delete(start);
      }
      if (start.cancelled || !input.may()) return { ok: false, code: "cancelled" };
      const late = startAnswer(documentId, input.seq);
      if (late) return late;
      const waits = found.filter(({ text }) => !input.allow?.includes(text));
      if (waits.length) return { ok: false, code: "secrets", ...foundShown(waits) };
      const id = () => randomBytes(16).toString("hex");
      const session = id(), allowed = [...new Set(found.map(({ text }) => print(session, text)))];
      const one: Session = { session, document: id(), documentId, ending: false, seq: doc.seq, cleared: doc.seq, allowed, ...FRESH, known: doc, guestBlocks: [], ownerTexts: startTexts(doc.blocks) };
      sessions.set(one.session, one);
      try {
        // In this order, a session that the next start goes on with always has the version it started from.
        deps.store.startGuests(documentId);
        save();
      } catch (error) {
        deps.store.stopGuests(documentId);
        sessions.delete(one.session);
        saveEndQuietly();
        throw error;
      }
      if (connected) sayOpen(one, channel.clear());
      dialAsNeeded();
      return { ok: true };
    },
    /** Lets guests see these texts of a held version, exactly as `status` names them, for as long as editing is on. False
     * when none of them is held. Throws when that is not saved. */
    allow(documentId: string, texts: readonly string[]): boolean {
      const one = ofDocument(documentId), found = one?.held?.found.filter(({ text }) => texts.includes(text)) ?? [];
      if (!one?.held || found.length === 0) return false;
      const before = one.allowed;
      one.allowed = [...new Set([...before, ...found.map(({ text }) => print(one.session, text))])];
      try {
        save();
      } catch (error) {
        one.allowed = before;
        throw error;
      }
      // The version stays held until a check finds nothing else in it.
      one.held.seq = -1;
      showChange(one);
      return true;
    },
    /** Stops editing at once, also while it starts. False when it was not on. The service hears it as soon as it can be
     * reached. Throws when the end is not saved, so that a restart could turn editing on again. A second call tries to save
     * it again. */
    stop(documentId: string): boolean {
      const waiting = [...starts].filter((start) => start.documentId === documentId), one = ofDocument(documentId);
      for (const start of waiting) start.cancelled = true;
      if (one) end(one);
      else if (endUnsaved && [...sessions.values()].some((other) => other.documentId === documentId)) saveEnd();
      else return waiting.length > 0;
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
    /** Null when no guest can edit and the service has confirmed that. A held version names only what is not allowed yet. */
    status(documentId: string): GuestSessionStatus | null {
      const one = ofDocument(documentId) ?? [...sessions.values()].find((other) => other.documentId === documentId);
      return one ? { state: one.ending ? "ending" : "open", connected: connected && channel.answers(), editors: one.editors,
        ...(one.held && !one.ending ? { held: { ...foundShown(one.held.found.filter(({ text }) => !one.allowed.includes(print(one.session, text)))), failed: one.held.failed } } : {}) } : null;
    },
    /** A start still checks this document. */
    starting: (documentId: string): boolean => [...starts].some((start) => start.documentId === documentId && !start.cancelled),
    /** The documents that guests can edit now, or that a start still checks. */
    documents: (): string[] => [...new Set([...[...sessions.values()].filter((one) => !one.ending), ...starts].map(({ documentId }) => documentId))],
    /** Ends the connection for a shutdown, while the store is still open. The sessions stay, and the next start goes on with them. */
    close(): void {
      closed = true;
      for (const start of starts) start.cancelled = true;
      for (const one of sessions.values()) {
        clearTimeout(one.timer);
        try {
          const seq = one.ending ? undefined : deps.store.summary(one.documentId)?.seq;
          if (seq !== undefined) saveSeq(one, seq);
        } catch {
          log("document guests: the newest change of an open document could not be saved");
        }
      }
      // The last chance to save a Stop that could not be saved. Without it the next start would open the session again.
      if (endUnsaved) saveEndQuietly();
      clearTimeout(saveTimer);
      channel.stop();
      connected = false;
    },
  };
}
export type GuestSessions = ReturnType<typeof createGuestSessions>;
