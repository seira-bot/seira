// The used nonces of the Admin's signed requests. A Cloud home keeps them on disk until no request that carries one can
// pass the clock check, so a restart never makes an accepted request acceptable again. Nothing is logged.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { ensurePrivateDir } from "./data-dir.ts";

/** How far a signed request's timestamp may be from this machine's clock. */
export const CLOUD_PAIRING_SKEW_S = 300;
/** How long a used nonce is refused: the whole window in which its timestamp can pass the clock check. */
export const CLOUD_PAIRING_NONCE_MS = 2 * CLOUD_PAIRING_SKEW_S * 1000;
export const CLOUD_NONCE_FILE = "cloud-nonces.json";
const MAX_NONCES = 10_000;

/** `early`: signed before a run whose nonces are not known could have ended. `unsaved`: the disk refused the record. */
export type CloudNonceUse = "ok" | "replayed" | "early" | "full" | "unsaved";

/** One route's used nonces. Only `ok` lets a request act, and by then its nonce is recorded. */
export interface CloudNonceBook {
  use(input: { nonce: string; timestamp: number; at: number }): CloudNonceUse;
}

export interface CloudNonceLedger {
  /** Each route has its own nonces, so one route's traffic never fills another's. */
  book(route: string): CloudNonceBook;
}

type Routes = Map<string, Map<string, number>>;

function bookOf(routes: Routes, route: string, state: { acceptsFrom: number }, save: () => boolean): CloudNonceBook {
  return {
    use({ nonce, timestamp, at }) {
      if (timestamp < state.acceptsFrom) return "early";
      for (const nonces of routes.values()) for (const [seen, until] of nonces) if (until < at) nonces.delete(seen);
      let nonces = routes.get(route);
      if (!nonces) routes.set(route, nonces = new Map());
      if (nonces.has(nonce)) return "replayed";
      if (nonces.size >= MAX_NONCES) return "full";
      nonces.set(nonce, at + CLOUD_PAIRING_NONCE_MS);
      if (save()) return "ok";
      nonces.delete(nonce);
      return "unsaved";
    },
  };
}

/** Nonces for one process only: for a test, never for a Cloud home. */
export function memoryCloudNonceLedger(): CloudNonceLedger {
  const routes: Routes = new Map(), state = { acceptsFrom: 0 };
  return { book: (route) => bookOf(routes, route, state, () => true) };
}

export function cloudNonceFile(dataDir: string): string {
  return join(dataDir, CLOUD_NONCE_FILE);
}

/** A run that ended before `at` accepted only requests signed before `at` plus the skew. */
function signedAfterRunBefore(at: number): number {
  return Math.ceil(at / 1000) + CLOUD_PAIRING_SKEW_S;
}

function serialize(acceptsFrom: number, routes: Routes): string {
  const saved: Record<string, Record<string, number>> = {};
  for (const [route, nonces] of routes) if (nonces.size) saved[route] = Object.fromEntries(nonces);
  return JSON.stringify({ v: 1, acceptsFrom, routes: saved }) + "\n";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function readLedger(file: string, at: number): { acceptsFrom: number; routes: Routes } | "missing" | "unreadable" {
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
  if (!isRecord(parsed) || parsed.v !== 1 || !Number.isSafeInteger(parsed.acceptsFrom) || !isRecord(parsed.routes)) return "unreadable";
  const routes: Routes = new Map();
  for (const [route, nonces] of Object.entries(parsed.routes)) {
    if (!isRecord(nonces)) return "unreadable";
    const kept = new Map<string, number>();
    for (const [nonce, until] of Object.entries(nonces)) {
      if (!Number.isSafeInteger(until)) return "unreadable";
      if ((until as number) >= at) kept.set(nonce, until as number);
    }
    routes.set(route, kept);
  }
  return { acceptsFrom: parsed.acceptsFrom as number, routes };
}

/**
 * The record a Cloud home's signed routes share. No record means no run before this one accepted a request: the
 * supervisor writes one before the server starts on a volume that served requests. An unreadable record means
 * nobody knows which nonces were used, so every request signed before this start plus the skew is refused. The record
 * keeps that limit, so a restart inside the wait keeps it too.
 */
export function openCloudNonceLedger(options: { file: string; now?: () => number }): CloudNonceLedger {
  const started = (options.now ?? Date.now)();
  const saved = readLedger(options.file, started);
  const routes: Routes = typeof saved === "object" ? saved.routes : new Map();
  const state = { acceptsFrom: typeof saved === "object" ? saved.acceptsFrom : saved === "missing" ? 0 : signedAfterRunBefore(started) };
  const save = (): boolean => {
    try { writeFileAtomic(options.file, serialize(state.acceptsFrom, routes), { mode: 0o600 }); return true; } catch { return false; }
  };
  save();
  return { book: (route) => bookOf(routes, route, state, save) };
}

/**
 * Runs before a home's server starts, with the volume locked, so the last run on it has ended. A volume that served
 * requests without a record kept none of its nonces: the record it gets refuses every request that run could have
 * accepted. A new volume needs no record.
 */
export function prepareCloudNonceLedger(dataDir: string, volume: "new" | "existing", now: () => number = Date.now): void {
  const file = cloudNonceFile(dataDir);
  if (volume === "new" || existsSync(file)) return;
  ensurePrivateDir(dataDir);
  writeFileAtomic(file, serialize(signedAfterRunBefore(now()), new Map()), { mode: 0o600 });
}
