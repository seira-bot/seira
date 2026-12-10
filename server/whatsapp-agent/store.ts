// Each bot's WhatsApp agent key, sealed under a key of its own (a 0600 file beside the store). No route, card, bot or
// log gets a key back; the box hides the data folder, so no bot's shell can open these files.
// Security invariant: a person may get messages from a connection only while its grant file exists. A revocation deletes
// the file before it writes the store: a delete needs no free space, so the revocation outlives a failed store write and
// a restart.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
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
  })).max(50).optional(),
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

export interface WhatsAppAgentStoreOptions {
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: unknown) => void;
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
  private readonly setTimer: (run: () => void, ms: number) => Timer;
  private readonly clearTimer: (timer: unknown) => void;
  private cache: StoreFile | null = null;
  private unreadableWarned = false;
  private readonly undo = new Map<string, { record: WhatsAppAgentRecord; timer: Timer }>();

  constructor(dataDir: string, options: WhatsAppAgentStoreOptions = {}) {
    this.file = join(dataDir, WHATSAPP_AGENT_FILE);
    this.keyFile = join(dataDir, WHATSAPP_AGENT_KEY_FILE);
    this.grants = join(dataDir, WHATSAPP_AGENT_GRANTS_DIR);
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  private key(create: boolean): string | null {
    try {
      const existing = readFileSync(this.keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/u.test(existing)) return existing;
    } catch {}
    if (!create) return null;
    const key = randomBytes(32).toString("hex");
    mkdirSync(join(this.keyFile, ".."), { recursive: true });
    writeFileAtomic(this.keyFile, `${key}\n`, { mode: 0o600 });
    return key;
  }

  private read(): StoreFile {
    if (this.cache) return this.cache;
    let data = EMPTY;
    if (existsSync(this.file)) {
      const key = this.key(false);
      try {
        if (!key) throw new Error("missing key");
        data = fileSchema.parse(JSON.parse(decryptBrowserState(readFileSync(this.file), key)));
      } catch {
        // Never log an unreadable file's contents.
        if (!this.unreadableWarned) console.warn("WhatsApp agents: the saved agents could not be opened; connect them again");
        this.unreadableWarned = true;
      }
    }
    this.cache = data;
    return data;
  }

  private write(agents: WhatsAppAgentRecord[]): void {
    const parsed = fileSchema.parse({ version: 1, agents });
    const key = this.key(true)!;
    mkdirSync(join(this.file, ".."), { recursive: true });
    writeFileAtomic(this.file, encryptBrowserState(JSON.stringify(parsed), key), { mode: 0o600 });
    this.cache = parsed;
  }

  list(): readonly WhatsAppAgentRecord[] {
    return this.read().agents;
  }

  get(botId: string): WhatsAppAgentRecord | null {
    return this.list().find((record) => record.botId === botId) ?? null;
  }

  put(record: WhatsAppAgentRecord): void {
    this.write([...this.list().filter((other) => other.botId !== record.botId), record]);
  }

  patch(botId: string, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>): WhatsAppAgentRecord | null {
    const current = this.get(botId);
    if (!current) return null;
    const next: WhatsAppAgentRecord = { ...current, ...patch, botId };
    this.write(this.list().map((record) => (record.botId === botId ? next : record)));
    return next;
  }

  private drop(botId: string): WhatsAppAgentRecord | null {
    const current = this.get(botId);
    if (!current) return null;
    const kept = this.list().filter((record) => record.botId !== botId);
    if (kept.length) this.write([...kept]);
    else { this.cache = EMPTY; rmSync(this.file, { force: true }); }
    return current;
  }

  remove(botId: string): WhatsAppAgentRecord | null {
    this.clearUndo(botId);
    const record = this.drop(botId);
    if (record?.connection) this.revoke(record.connection);
    return record;
  }

  private clearUndo(botId: string): void {
    const slot = this.undo.get(botId);
    if (!slot) return;
    this.clearTimer(slot.timer);
    this.undo.delete(botId);
  }

  removeForUndo(botId: string): WhatsAppAgentRecord | null {
    const record = this.drop(botId);
    if (!record) return null;
    this.clearUndo(botId);
    const { pending: _cancelled, ...kept } = record;
    const slot: { record: WhatsAppAgentRecord; timer: Timer } = {
      record: kept,
      timer: this.setTimer(() => {
        if (this.undo.get(botId) !== slot) return;
        this.undo.delete(botId);
        if (slot.record.connection) this.revoke(slot.record.connection);
      }, WHATSAPP_AGENT_UNDO_MS),
    };
    (slot.timer as { unref?(): unknown } | null)?.unref?.();
    this.undo.set(botId, slot);
    return record;
  }

  canUndo(botId: string): boolean {
    return this.undo.has(botId);
  }

  restore(botId: string): WhatsAppAgentRecord | null {
    const slot = this.undo.get(botId);
    if (!slot) return null;
    this.clearUndo(botId);
    this.put(slot.record);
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

  /** Lets this connection send to this person. Throws when the grant could not be written. */
  grant(connection: string, to: string): void {
    mkdirSync(this.grants, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.grantFile(connection, to), "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  granted(connection: string | undefined, to: string | undefined): boolean {
    return Boolean(connection && to) && existsSync(this.grantFile(connection!, to!));
  }

  /** Ends every grant of a connection. False when one could not be deleted. */
  revoke(connection: string): boolean {
    let names: string[];
    try {
      names = readdirSync(this.grants);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    let all = true;
    for (const name of names.filter((other) => other.startsWith(`${connection}.`))) {
      try {
        unlinkSync(join(this.grants, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") all = false;
      }
    }
    return all;
  }

  /** Deletes the grants of connections that no saved agent and no Undo holds. */
  pruneGrants(): void {
    const kept = new Set([...this.list(), ...[...this.undo.values()].map((slot) => slot.record)].map((record) => record.connection).filter(Boolean));
    let names: string[];
    try {
      names = readdirSync(this.grants);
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
