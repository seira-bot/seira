// Each bot's WhatsApp agent key, sealed under a key of its own (a 0600 file beside the store). No route, card, bot or
// log gets a key back; the box hides the data folder, so no bot's shell can open these files.
// Security invariant: a person may get messages from a connection only while its grant file exists. A revocation deletes
// the file and syncs its folder before it writes the store, so it outlives a failed store write, a restart and a power
// loss. A grant is written and synced before the store names its person. No workspace backup carries these files.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { renameWithRetry } from "../atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "../browser-sites.ts";

export const WHATSAPP_AGENT_FILE = "whatsapp-agents.json.enc";
export const WHATSAPP_AGENT_KEY_FILE = "whatsapp-agent-key";
export const WHATSAPP_AGENT_GRANTS_DIR = "whatsapp-agent-grants";
export const WHATSAPP_AGENT_NOTICES = ["failed", "paused", "unsupported"] as const;
export const WHATSAPP_AGENT_UNDO_MS = 60_000;

const stateSchema = z.enum(["checking", "waiting_first_message", "connected", "key_rejected", "used_elsewhere", "unreachable"]);
const recordSchema = z.object({
  botId: z.string().min(1).max(200),
  key: z.string().min(1).max(4_096),
  keyTail: z.string().max(8),
  /** This connection. A new key makes a new one; Undo keeps it. An owed reply goes only to the connection that took it. */
  connection: z.string().regex(/^[0-9a-f]{32}$/u).optional(),
  creatorId: z.string().min(1).max(200).optional(),
  /** The upstream offset is an int64: kept as a decimal string. */
  offset: z.string().regex(/^\d{1,20}$/u).optional(),
  threadId: z.string().min(1).max(200).optional(),
  /** The person whose conversation `threadId` holds. A message from another person starts a new conversation. */
  threadCreatorId: z.string().min(1).max(200).optional(),
  /**
   * Replies still owed: the message id and how many reply parts have a known result. `sending` marks that part `sent`
   * was started and its result is not saved: it may have reached WhatsApp, so it is never sent again. `connection` and
   * `to` name the connection and the person that the reply is owed to. `notice`: the person is owed this line in place
   * of a reply.
   */
  pending: z.array(z.object({
    id: z.string().min(1).max(200),
    sent: z.number().int().min(0).max(1_000),
    sending: z.literal(true).optional(),
    connection: z.string().max(64).optional(),
    to: z.string().min(1).max(200).optional(),
    notice: z.enum(WHATSAPP_AGENT_NOTICES).optional(),
    noticeOffset: z.string().regex(/^\d{1,20}$/u).optional(),
  })).max(50).optional(),
  /** Completed notices for the current connection and offset. */
  completedNotices: z.array(z.string().min(1).max(200)).optional(),
  /** Replies with a part whose result is unknown: never sent again. */
  uncertain: z.array(z.string().min(1).max(200)).max(50).optional(),
  state: stateSchema,
  lastMessageAt: z.number().optional(),
  countDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
  count: z.number().int().min(0),
  connectedAt: z.number(),
});
const fileSchema = z.object({ version: z.literal(1), agents: z.array(recordSchema).max(500) });

export type WhatsAppAgentState = z.infer<typeof stateSchema>;
export type WhatsAppAgentRecord = z.infer<typeof recordSchema>;
export type WhatsAppAgentNotice = (typeof WHATSAPP_AGENT_NOTICES)[number];
type StoreFile = z.infer<typeof fileSchema>;
type Timer = unknown;

/** The file steps of the store. Each one throws when it fails. */
export interface WhatsAppAgentDisk {
  /** Null when there is no such file. */
  read(path: string): Buffer | null;
  /** False when there is no such file; throws when that is not known. */
  exists(path: string): boolean;
  /** Empty when there is no such folder. */
  list(dir: string): string[];
  mkdir(dir: string): void;
  /** Makes a new file, not yet synced. */
  create(path: string, data: string | Buffer, mode: number): void;
  sync(path: string): void;
  rename(from: string, to: string): void;
  unlink(path: string): void;
  /** Syncs the folder that holds this path, so its new, renamed or deleted entry outlives a power loss. */
  syncEntry(path: string): void;
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export const nodeDisk: WhatsAppAgentDisk = {
  read(path) {
    try {
      return readFileSync(path);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  },
  exists: (path) => statSync(path, { throwIfNoEntry: false }) !== undefined,
  list(dir) {
    try {
      return readdirSync(dir);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
  },
  mkdir: (dir) => void mkdirSync(dir, { recursive: true, mode: 0o700 }),
  create: (path, data, mode) => writeFileSync(path, data, { flag: "wx", mode }),
  sync(path) {
    const fd = openSync(path, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  },
  rename: (from, to) => renameWithRetry(from, to),
  unlink: (path) => unlinkSync(path),
  syncEntry(path) {
    // Windows exposes no folder fsync: no power-loss guarantee is claimed there.
    if (process.platform === "win32") return;
    const fd = openSync(dirname(path), "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  },
};

/** Temp file, sync, rename, then the folder: a reader sees the whole old or the whole new file. */
function writeDurably(disk: WhatsAppAgentDisk, path: string, data: string | Buffer): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    disk.create(temp, data, 0o600);
    disk.sync(temp);
    disk.rename(temp, path);
  } catch (error) {
    try {
      disk.unlink(temp);
    } catch {}
    throw error;
  }
  disk.syncEntry(path);
}

export interface WhatsAppAgentStoreOptions {
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: unknown) => void;
  disk?: WhatsAppAgentDisk;
}

const EMPTY: StoreFile = { version: 1, agents: [] };

export const keyTail = (key: string): string => key.slice(-4);

function dayOf(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export class WhatsAppAgentStore {
  private readonly file: string;
  private readonly keyFile: string;
  private readonly grants: string;
  private readonly disk: WhatsAppAgentDisk;
  private readonly setTimer: (run: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: unknown) => void;
  private cache: StoreFile | null = null;
  private unreadableWarned = false;
  private unknownWarned = false;
  private readonly undo = new Map<string, { record: WhatsAppAgentRecord; timer: Timer }>();

  constructor(dataDir: string, options: WhatsAppAgentStoreOptions = {}) {
    this.file = join(dataDir, WHATSAPP_AGENT_FILE);
    this.keyFile = join(dataDir, WHATSAPP_AGENT_KEY_FILE);
    this.grants = join(dataDir, WHATSAPP_AGENT_GRANTS_DIR);
    this.disk = options.disk ?? nodeDisk;
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** A key file that cannot be read throws: only a missing or malformed one is made again. */
  private key(create: boolean): string | null {
    const existing = this.disk.read(this.keyFile)?.toString("utf8").trim();
    if (existing !== undefined && /^[0-9a-f]{64}$/u.test(existing)) return existing;
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    this.disk.mkdir(dirname(this.keyFile));
    writeDurably(this.disk, this.keyFile, `${key}\n`);
    return key;
  }

  /**
   * The saved agents, or null when the file or its key could not be read at all (such as EIO). That state is unknown, not
   * empty: it is not cached, so a later read tries again. A missing file, a missing key and a file that does not decrypt
   * or parse count as empty, as before.
   */
  private load(): StoreFile | null {
    if (this.cache) return this.cache;
    let data = EMPTY;
    let sealed: Buffer | null;
    let key: string | null = null;
    try {
      sealed = this.disk.read(this.file);
      if (sealed) key = this.key(false);
    } catch {
      // Never log the error text: it can name a path.
      if (!this.unknownWarned) console.warn("WhatsApp agents: the saved agents could not be read; changes wait until they can");
      this.unknownWarned = true;
      return null;
    }
    this.unknownWarned = false;
    try {
      if (sealed) {
        if (!key) throw new Error("missing key");
        data = fileSchema.parse(JSON.parse(decryptBrowserState(sealed, key)));
      }
    } catch {
      // Never log an unreadable file's contents.
      if (!this.unreadableWarned) console.warn("WhatsApp agents: the saved agents could not be opened; connect them again");
      this.unreadableWarned = true;
    }
    this.cache = data;
    return data;
  }

  /** For reads: an unknown state shows no agents and caches nothing. */
  private read(): StoreFile {
    return this.load() ?? EMPTY;
  }

  /** For changes: throws while the state is unknown, so no change can drop a record that was never read. */
  private loadForChange(): StoreFile {
    const data = this.load();
    if (!data) throw new Error("WhatsApp agents: the saved agents could not be read");
    return data;
  }

  private write(agents: WhatsAppAgentRecord[]): void {
    const parsed = fileSchema.parse({ version: 1, agents });
    const key = this.key(true)!;
    this.disk.mkdir(dirname(this.file));
    writeDurably(this.disk, this.file, encryptBrowserState(JSON.stringify(parsed), key));
    this.cache = parsed;
  }

  list(): readonly WhatsAppAgentRecord[] {
    return this.read().agents;
  }

  get(botId: string): WhatsAppAgentRecord | null {
    return this.list().find((record) => record.botId === botId) ?? null;
  }

  put(record: WhatsAppAgentRecord): void {
    this.write([...this.loadForChange().agents.filter((other) => other.botId !== record.botId), record]);
  }

  patch(botId: string, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>): WhatsAppAgentRecord | null {
    const agents = this.loadForChange().agents;
    const current = agents.find((record) => record.botId === botId);
    if (!current) return null;
    const next: WhatsAppAgentRecord = { ...current, ...patch, botId };
    if (next.offset !== current.offset || next.connection !== current.connection || next.creatorId !== current.creatorId) {
      delete next.completedNotices;
    }
    this.write(agents.map((record) => (record.botId === botId ? next : record)));
    return next;
  }

  private drop(botId: string): WhatsAppAgentRecord | null {
    const agents = this.loadForChange().agents;
    const current = agents.find((record) => record.botId === botId);
    if (!current) return null;
    const kept = agents.filter((record) => record.botId !== botId);
    if (kept.length) {
      this.write(kept);
      return current;
    }
    try {
      this.disk.unlink(this.file);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    this.disk.syncEntry(this.file);
    this.cache = EMPTY;
    return current;
  }

  /** Ends the connection's grants first, then forgets the record. Throws when the record could not be forgotten. */
  remove(botId: string): WhatsAppAgentRecord | null {
    this.loadForChange();
    this.clearUndo(botId);
    const connection = this.get(botId)?.connection;
    if (connection) this.revokeLogged(connection);
    return this.drop(botId);
  }

  private clearUndo(botId: string): void {
    const slot = this.undo.get(botId);
    if (!slot) return;
    this.clearTimer(slot.timer);
    this.undo.delete(botId);
  }

  /**
   * Like remove, and keeps a copy for Undo. The copy owes no reply and names no person: after an Undo the person writes
   * again and WhatsApp confirms them before anything goes out.
   */
  removeForUndo(botId: string): WhatsAppAgentRecord | null {
    this.loadForChange();
    const current = this.get(botId);
    if (!current) return null;
    if (current.connection) this.revokeLogged(current.connection);
    this.drop(botId);
    this.clearUndo(botId);
    const { pending: _cancelled, completedNotices: _completed, creatorId: _confirmedAgain, ...kept } = current;
    const slot: { record: WhatsAppAgentRecord; timer: Timer } = {
      record: kept.state === "connected" ? { ...kept, state: "waiting_first_message" } : kept,
      timer: this.setTimer(() => {
        if (this.undo.get(botId) !== slot) return;
        this.undo.delete(botId);
        if (slot.record.connection) this.revokeLogged(slot.record.connection);
      }, WHATSAPP_AGENT_UNDO_MS),
    };
    (slot.timer as { unref?(): unknown } | null)?.unref?.();
    this.undo.set(botId, slot);
    return current;
  }

  canUndo(botId: string): boolean {
    return this.undo.has(botId);
  }

  /** Throws when the record could not be saved; the Undo then stays. */
  restore(botId: string): WhatsAppAgentRecord | null {
    const slot = this.undo.get(botId);
    if (!slot) return null;
    this.put(slot.record);
    this.clearUndo(botId);
    return slot.record;
  }

  noteInbound(botId: string, at: number): void {
    const current = this.get(botId);
    if (!current) return;
    const today = dayOf(at);
    this.patch(botId, { lastMessageAt: at, countDay: today, count: current.countDay === today ? current.count + 1 : 1 });
  }

  private grantFile(connection: string, to: string): string {
    return join(this.grants, `${connection}.${createHash("sha256").update(`${connection}\n${to}`).digest("hex").slice(0, 32)}`);
  }

  /** Lets this connection send to this person. Throws when the grant could not be made durable. */
  grant(connection: string, to: string): void {
    this.disk.mkdir(this.grants);
    this.disk.syncEntry(this.grants);
    writeDurably(this.disk, this.grantFile(connection, to), "");
  }

  /** Any doubt answers false. */
  granted(connection: string | undefined, to: string | undefined): boolean {
    if (!connection || !to) return false;
    try {
      return this.disk.exists(this.grantFile(connection, to));
    } catch {
      return false;
    }
  }

  /** True only when the grant is known to be gone: what was owed under it may be dropped. */
  grantGone(connection: string | undefined, to: string | undefined): boolean {
    if (!connection || !to) return true;
    try {
      return !this.disk.exists(this.grantFile(connection, to));
    } catch {
      return false;
    }
  }

  /** Ends every grant of a connection and syncs the folder. False when that is not known to be durable. */
  revoke(connection: string): boolean {
    let names: string[];
    try {
      names = this.disk.list(this.grants).filter((name) => name.startsWith(`${connection}.`));
    } catch {
      return false;
    }
    let all = true;
    for (const name of names) {
      try {
        this.disk.unlink(join(this.grants, name));
      } catch (error) {
        if (!missing(error)) all = false;
      }
    }
    if (!names.length) return all;
    try {
      this.disk.syncEntry(join(this.grants, names[0]!));
    } catch {
      return false;
    }
    return all;
  }

  /** Like revoke, and says so when the grants may still exist. Safe to ignore: no message goes out without a grant. */
  private revokeLogged(connection: string): void {
    if (!this.revoke(connection)) console.warn("WhatsApp agents: the grants of a removed connection could not all be ended; they are ended at the next start");
  }

  /** Deletes the grants of connections that no saved agent and no Undo holds. Does nothing while the saved agents are unknown. */
  pruneGrants(): void {
    const saved = this.load();
    if (!saved) return;
    const kept = new Set([...saved.agents, ...[...this.undo.values()].map((slot) => slot.record)].map((record) => record.connection).filter(Boolean));
    let names: string[];
    try {
      names = this.disk.list(this.grants);
    } catch {
      return;
    }
    for (const connection of new Set(names.map((name) => name.split(".")[0]!))) if (!kept.has(connection)) this.revoke(connection);
  }

  secretValues(): string[] {
    const held = [...this.list(), ...[...this.undo.values()].map((slot) => slot.record)];
    return [...new Set(held.flatMap((record) => [record.key, record.creatorId, record.threadCreatorId, ...(record.pending ?? []).map((item) => item.to)]
      .filter((value): value is string => Boolean(value))))];
  }
}
