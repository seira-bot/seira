import { readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { removeDeadTempFiles, writeFileDurably } from "../atomic.ts";
import { ESTATE_CREDENTIAL, type EstateService, newEstateCredential } from "./estate-service.ts";

/** In the data folder, owner-only, and in no backup. */
export const ESTATE_CONNECTION_FILE = "estate-connection.json";
export const ESTATE_CODE_WARNING = "Enter this code only if you started this connection yourself.";

const DAY_MS = 24 * 60 * 60_000;
const IDLE_MS = 30 * DAY_MS;
const LIFETIME_MS = 180 * DAY_MS;
const REFRESH_AFTER_MS = DAY_MS;
const SLOW_DOWN_MS = 5_000;

const endedSchema = z.enum(["denied", "code_expired", "starter_left", "not_saved", "failed", "idle", "max_age", "reused", "revoked"]);
/** Why the last connection or request is over. A new approval is needed after each of them. */
export type EstateEnded = z.infer<typeof endedSchema>;

const credential = z.string().regex(ESTATE_CREDENTIAL);
const heldSchema = z.object({
  version: z.literal(1), service: z.string(), credential, next: credential.optional(), approvedAt: z.number(), refreshedAt: z.number(),
});
const fileSchema = z.union([heldSchema, z.object({ version: z.literal(1), ended: endedSchema })]);
type Held = z.infer<typeof heldSchema>;

export type EstateConnectionStatus =
  | { state: "unavailable" }
  | { state: "none" }
  /** `code` only for the session that asked for it. */
  | { state: "pending"; expiresAt: number; code?: { userCode: string; verificationUrl: string; warning: string } }
  | { state: "connected"; approvedAt: number; endsAt: number }
  | { state: "ended"; reason: EstateEnded };

export interface EstateStarter {
  sessionId: string;
  /** Read again at the approval: an admin who has left since the start connects nothing. */
  stillAdmin(): boolean;
}

interface Pending { credential: string; starter: EstateStarter; userCode: string; verificationUrl: string; expiresAt: number; intervalMs: number }

function readStored(file: string): z.infer<typeof fileSchema> | null {
  try {
    return fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** This server's one connection to the Estates service. Security: the credential leaves it only through `withCredential`. */
export function createEstateConnection(deps: { dataDir: string; service: EstateService | null; log?: (line: string) => void }) {
  const { service } = deps, log = deps.log ?? (() => {});
  const file = join(deps.dataDir, ESTATE_CONNECTION_FILE);
  const removeLeftovers = () => removeDeadTempFiles(dirname(file), [basename(file)]);
  removeLeftovers();

  const stored = readStored(file);
  // Security: a credential goes only to the service that approved it.
  let foreign = stored !== null && "credential" in stored && stored.service !== service?.origin;
  let held: Held | null = stored && "credential" in stored && !foreign ? stored : null;
  let ended: EstateEnded | null = stored && "ended" in stored ? stored.ended : null;
  let pending: Pending | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing: Promise<boolean> | null = null;
  let leases = 0;
  /** Security: work that waits for the service holds this signal and changes nothing once it is aborted, so an answer
   * that comes after a disconnect cannot bring the connection back. */
  let run = new AbortController();

  const abandonRun = () => {
    run.abort();
    run = new AbortController();
    clearTimeout(pollTimer);
    pending = null;
    refreshing = null;
  };
  const removeFile = () => {
    try {
      rmSync(file, { force: true });
    } catch {
      log("estates: the connection file could not be deleted");
    }
  };
  const save = (value: z.infer<typeof fileSchema>) => writeFileDurably(file, JSON.stringify(value), { mode: 0o600 });

  const endRequest = (reason: EstateEnded) => {
    abandonRun();
    ended = reason;
    log(`estates: the connection request is over (${reason})`);
  };
  const endConnection = (reason: EstateEnded) => {
    abandonRun();
    held = null;
    ended = reason;
    log(`estates: the connection has ended (${reason})`);
    try {
      save({ version: 1, ended: reason });
    } catch {
      removeFile();
    }
  };

  const current = (): Held | null => {
    if (!held) return null;
    const now = Date.now();
    const reason = now >= held.approvedAt + LIFETIME_MS ? "max_age" : now >= held.refreshedAt + IDLE_MS ? "idle" : null;
    if (!reason) return held;
    const { credential } = held;
    endConnection(reason);
    void service?.revoke(credential);
    return null;
  };

  const approved = (from: EstateService, request: Pending) => {
    const now = Date.now();
    const refusal = now >= request.expiresAt ? "code_expired" : request.starter.stillAdmin() ? null : "starter_left";
    if (refusal) {
      endRequest(refusal);
      void from.revoke(request.credential);
      return;
    }
    const next: Held = { version: 1, service: from.origin, credential: request.credential, approvedAt: now, refreshedAt: now };
    try {
      save(next);
    } catch {
      // A save that fails late can leave the new file in place.
      removeFile();
      endRequest("not_saved");
      void from.revoke(request.credential);
      return;
    }
    abandonRun();
    held = next;
    ended = null;
    foreign = false;
    log("estates: connected");
  };

  const pollLater = (from: EstateService, request: Pending) => {
    const { signal } = run;
    pollTimer = setTimeout(() => {
      void (async () => {
        if (Date.now() >= request.expiresAt) {
          endRequest("code_expired");
          // The approval can have come after the last poll.
          void from.revoke(request.credential);
          return;
        }
        const answer = await from.poll(request.credential, signal);
        if (signal.aborted) return;
        if (answer === "approved") return approved(from, request);
        if (answer === "denied") return endRequest("denied");
        if (answer === "expired" || answer === "ended") return endRequest("code_expired");
        if (answer !== "pending") request.intervalMs += SLOW_DOWN_MS;
        pollLater(from, request);
      })().catch(() => {
        if (pending !== request) return;
        void from.revoke(request.credential);
        endRequest("failed");
      });
    }, Math.max(0, Math.min(request.intervalMs, request.expiresAt - Date.now())));
    pollTimer.unref();
  };

  const rotate = async (from: EstateService, before: Held): Promise<boolean> => {
    const { signal } = run;
    const asked = { ...before, next: before.next ?? newEstateCredential() };
    if (!before.next) {
      // On disk before it is sent: after a lost answer or a crash, the same request is asked again. The service takes
      // that as the same refresh; the old credential with any other replacement would count as reuse.
      try {
        save(asked);
      } catch {
        return false;
      }
      held = asked;
    }
    const answer = await from.refresh(asked.credential, asked.next, signal);
    if (signal.aborted || answer === "unreachable") return false;
    if (answer !== "refreshed") {
      endConnection(answer === "reused" ? "reused" : "revoked");
      return false;
    }
    const { next, ...rest } = asked;
    const now = Date.now();
    held = { ...rest, credential: next, refreshedAt: now, approvedAt: Math.min(rest.approvedAt, now) };
    try {
      save(held);
    } catch {
      log("estates: a refresh could not be saved; the next start asks for it again");
    }
    return true;
  };

  /** A clock set back would stretch the limits, so a time in the future also asks for a refresh, which sets it to now. */
  const refreshDue = (live: Held): boolean => {
    const now = Date.now();
    return live.next !== undefined || now >= live.refreshedAt + REFRESH_AFTER_MS || now < live.refreshedAt || now < live.approvedAt;
  };

  const status = (sessionId?: string): EstateConnectionStatus => {
    if (!service) return { state: "unavailable" };
    if (pending) {
      const { userCode, verificationUrl, expiresAt, starter } = pending;
      return { state: "pending", expiresAt, ...(starter.sessionId === sessionId ? { code: { userCode, verificationUrl, warning: ESTATE_CODE_WARNING } } : {}) };
    }
    const live = current();
    if (live) return { state: "connected", approvedAt: live.approvedAt, endsAt: Math.min(live.refreshedAt + IDLE_MS, live.approvedAt + LIFETIME_MS) };
    return ended ? { state: "ended", reason: ended } : { state: "none" };
  };

  return {
    status,

    /** Asks for a code. A newer start replaces an open request, whose code then connects nothing. */
    async start(starter: EstateStarter): Promise<EstateConnectionStatus | { refused: "unavailable" | "connected" | "replaced" }> {
      if (!service) return { refused: "unavailable" };
      if (current()) return { refused: "connected" };
      const replaced = pending?.credential;
      abandonRun();
      if (replaced) void service.revoke(replaced);
      const { signal } = run;
      const credential = newEstateCredential(), askedAt = Date.now();
      const code = await service.start(credential, signal);
      if (signal.aborted) return { refused: "replaced" };
      if (!code) return { refused: "unavailable" };
      ended = null;
      pending = { credential, starter, userCode: code.userCode, verificationUrl: code.verificationUrl, expiresAt: askedAt + code.expiresInMs, intervalMs: code.intervalMs };
      pollLater(service, pending);
      return status(starter.sessionId);
    },

    /** Runs `work` with the credential, refreshed first when it is a day old, or answers null when there is none to use.
     * `signal` aborts once the connection is over. Security: a refresh starts only while no `work` runs, and `work` waits
     * for a refresh, so a replaced credential is never presented; after a refresh without an answer neither one is. */
    async withCredential<T>(work: (credential: string, signal: AbortSignal) => Promise<T>): Promise<T | null> {
      for (;;) {
        const live = current();
        if (!service || !live) return null;
        if (!refreshing && (leases > 0 || !refreshDue(live))) {
          leases += 1;
          try {
            return await work(live.credential, run.signal);
          } finally {
            leases -= 1;
          }
        }
        const mine = refreshing ??= rotate(service, live);
        const refreshed = await mine;
        if (refreshing === mine) refreshing = null;
        if (!refreshed) return null;
      }
    },

    /** Forgets the credential here first, then tells the service. `revoked` is false when the service did not hear it: the
     * connection there then ends by itself after 30 days. */
    async disconnect(): Promise<{ revoked: boolean }> {
      const credential = pending?.credential ?? held?.credential;
      const elsewhere = foreign;
      abandonRun();
      held = null;
      ended = null;
      foreign = false;
      let failure: unknown;
      try {
        rmSync(file, { force: true });
        removeLeftovers();
      } catch (error) {
        failure = error;
      }
      // After a refresh without an answer this can be a replaced credential, which ends the connection as well.
      const revoked = credential && service ? await service.revoke(credential) : !elsewhere;
      if (failure) throw failure;
      log("estates: disconnected");
      return { revoked };
    },
  };
}
export type EstateConnection = ReturnType<typeof createEstateConnection>;
