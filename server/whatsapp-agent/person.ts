// The person a WhatsApp connection may write to. Security invariant: saved or restored state never authorizes a message by
// itself. A person counts only while the saved state names them for the current connection, their grant file exists, and
// WhatsApp confirmed them since this connection started in this process.
import type { WaAgentClient } from "./client.ts";
import { WaAgentError } from "./client.ts";
import { retryDelayMs } from "./delivery.ts";
import type { WhatsAppAgentStore, WhatsAppAgentRecord } from "./store.ts";

export interface PersonEntry {
  botId: string;
  connection: string;
  client: Pick<WaAgentClient, "sendStatus">;
  statuses: { run<T>(job: () => Promise<T>): Promise<T> };
  /** The saved person that WhatsApp confirmed since this entry started: until then nothing goes to them. */
  person: string | null;
  confirming: boolean;
  confirmTries: number;
}

type Owed = NonNullable<WhatsAppAgentRecord["pending"]>[number];

export interface PersonGateDeps<E extends PersonEntry> {
  saved: Pick<WhatsAppAgentStore, "get" | "grant" | "granted" | "grantGone">;
  /** False means the entry must do nothing more. */
  usable(entry: E): boolean;
  /** Writes the saved state. False when the write failed. */
  persist(botId: string, patch: Partial<Omit<WhatsAppAgentRecord, "botId">>): boolean;
  /** WhatsApp refused the person or the key: the connection ends. */
  refused(entry: E, error: unknown): void;
  /** Settles the entry's owed replies again, now or after `ms`. */
  resume(entry: E, ms?: number): void;
  log(line: string): void;
}

export function createPersonGate<E extends PersonEntry>(deps: PersonGateDeps<E>) {
  const { saved } = deps;
  /** The saved creator, while their grant is known to exist. */
  const bound = (record: WhatsAppAgentRecord | null | undefined): string | undefined =>
    record?.creatorId && saved.granted(record.connection, record.creatorId) ? record.creatorId : undefined;

  /** The person this entry may write to now: saved, granted, and confirmed by WhatsApp since the entry started. */
  const personOf = (entry: E): string | undefined => {
    const record = saved.get(entry.botId);
    return record?.connection === entry.connection && entry.person !== null && bound(record) === entry.person ? entry.person : undefined;
  };

  /** The saved creator's grant is known to be gone, or no creator is saved: what was owed to them ends. */
  const ended = (entry: E): boolean => {
    const record = saved.get(entry.botId);
    return !record?.creatorId || record.connection !== entry.connection || saved.grantGone(record.connection, record.creatorId);
  };

  /** An owed reply belongs to this connection and to its saved person. Sending needs more: see personOf. */
  const belongs = (record: WhatsAppAgentRecord, item: Owed): boolean =>
    Boolean(record.connection) && item.connection === record.connection && item.to !== undefined && item.to === record.creatorId;

  /**
   * The person WhatsApp just confirmed for this connection: their grant and the saved state are written and synced
   * again before anything goes to them. False when that could not be saved.
   */
  function bind(entry: E, person: string): boolean {
    try {
      saved.grant(entry.connection, person);
    } catch {
      deps.log("whatsapp agent: the saved state could not be written");
      return false;
    }
    if (!deps.persist(entry.botId, { creatorId: person }) || bound(saved.get(entry.botId)) !== person) return false;
    entry.person = person;
    return true;
  }

  /**
   * Asks WhatsApp whether the saved person is still this agent's creator, with a read status on their own message.
   * Until it answers yes, nothing goes to them; a refusal ends what the connection owes them.
   */
  async function confirm(entry: E, messageId: string): Promise<void> {
    const person = bound(saved.get(entry.botId));
    if (entry.confirming || !person || !deps.usable(entry)) return;
    entry.confirming = true;
    let confirmed = false;
    try {
      await entry.statuses.run(() => entry.client.sendStatus(messageId, false));
      confirmed = deps.usable(entry) && bound(saved.get(entry.botId)) === person && bind(entry, person);
    } catch (error) {
      if (!deps.usable(entry)) return;
      const kind = error instanceof WaAgentError ? error.kind : null;
      if (kind === "not_creator" || kind === "key_rejected") return deps.refused(entry, error);
      deps.log("whatsapp agent: the person could not be checked");
    } finally {
      entry.confirming = false;
    }
    if (!deps.usable(entry)) return;
    if (!confirmed) {
      entry.confirmTries += 1;
      return deps.resume(entry, retryDelayMs(entry.confirmTries));
    }
    entry.confirmTries = 0;
    deps.resume(entry);
  }

  return { bound, personOf, ended, belongs, bind, confirm };
}
