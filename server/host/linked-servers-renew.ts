// The inviter's side of a new credential for a link through Seira Relay: when a link gets one, how long the old one still
// works, and which of the two a request brought.
//
// Security invariants:
// - A new credential leaves this server only in the answer to an exchange that the link's own credential was good for,
//   inside its relay session. It is kept in memory until the joiner uses it; the record holds only its sha256.
// - The old one stops as soon as the joiner has used the new one, and in any case RENEW_WINDOW_MS after the change began.
//   A restart begins that time again. Then this server also ends the relay sessions that the old one opened.
// - One link changes at a time, and only while the relay's admission set has room for one more value.
import { hashSecret, newToken, linkSecrets, sameHash, type LinksFile, type StoredLink } from "./linked-servers-store.ts";

export const RENEW_EVERY_MS = 90 * 24 * 60 * 60_000;
export const RENEW_WINDOW_MS = 10 * 60_000;

export interface LinkRenewalDeps {
  file: LinksFile;
  now(): number;
  save(): void;
  /** How many more values the relay can admit. */
  room(): number;
  /** The values that may open a session changed: the relay hears of it now. */
  changed(): void;
  /** Ends this link's relay sessions that another credential than one of these (by hash) opened. */
  outdated(id: string, good: readonly string[]): void;
  /** The change is over. `used`: the joiner has used the new credential. */
  done(record: StoredLink, used: boolean): void;
  log(line: string): void;
  windowMs?: number | undefined;
}

export type LinkRenewal = ReturnType<typeof createLinkRenewal>;

export function createLinkRenewal({ file, now, save, room, changed, outdated, done, log, windowMs = RENEW_WINDOW_MS }: LinkRenewalDeps) {
  /** The new credentials that this process made and the joiner has not used yet, by link id. */
  const made = new Map<string, string>();
  const timers = new Set<NodeJS.Timeout>();
  /** The change that is open for a link. The timer of one that is over must not end a later one. */
  const changes = new Map<string, object>();

  function finish(record: StoredLink, used: boolean): void {
    const { tokenHash, nextHash, renewedAt } = record;
    record.tokenHash = nextHash;
    record.renewedAt = now();
    delete record.nextHash;
    try { save(); } catch (error) {
      // The old credential must stop also when the record cannot be written: the next write has it.
      if (used) {
        Object.assign(record, { tokenHash, nextHash });
        if (renewedAt === undefined) delete record.renewedAt; else record.renewedAt = renewedAt;
        throw error;
      }
    }
    made.delete(record.id);
    changes.delete(record.id);
    changed();
    done(record, used);
  }

  function arm(record: StoredLink): void {
    const change = {};
    changes.set(record.id, change);
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!file.links.includes(record)) return;
      if (changes.get(record.id) === change) finish(record, false);
      outdated(record.id, linkSecrets(record));
    }, windowMs);
    timer.unref?.();
    timers.add(timer);
  }

  /** Puts a new credential beside the one in use. Undefined when the record could not be written: then nothing changed. */
  function make(record: StoredLink): string | undefined {
    const token = newToken(), before = { ...record };
    record.nextHash = hashSecret(token);
    delete record.renew;
    try { save(); } catch (error) {
      delete record.nextHash;
      Object.assign(record, before);
      log(`linked servers: a new credential for a link could not be kept (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
    made.set(record.id, token);
    changed();
    return token;
  }

  return {
    /** The link's new credential for this answer, when it has one to take: again in each answer until the joiner uses it. */
    next(record: StoredLink): string | undefined {
      if (record.nextHash !== undefined) return made.get(record.id) ?? make(record);
      const due = record.renew === true || now() - (record.renewedAt ?? record.createdAt) >= RENEW_EVERY_MS;
      if (!due || file.links.some((one) => one.nextHash !== undefined) || room() < 1) return undefined;
      const token = make(record);
      if (token) arm(record);
      return token;
    },
    /** This request brought the credential with this hash. The first use of a new one ends the old one. */
    used(record: StoredLink, hash: string): void {
      if (record.nextHash === undefined || !sameHash(record.nextHash, hash)) return;
      try { finish(record, true); } catch { /* both stay good until a write succeeds or the time is over */ }
    },
    /** An admin wants a new credential for this link: it goes out with the next answer that can carry it. */
    ask(record: StoredLink): void {
      if (record.nextHash !== undefined || record.renew) return;
      record.renew = true;
      try { save(); } catch (error) { delete record.renew; throw error; }
    },
    /** At start: a change that a restart cut short gets its whole time again. */
    resume(): void { for (const record of file.links) if (record.nextHash !== undefined) arm(record); },
    forget(id: string): void { made.delete(id); changes.delete(id); },
    close(): void { for (const timer of timers) clearTimeout(timer); timers.clear(); },
  };
}
