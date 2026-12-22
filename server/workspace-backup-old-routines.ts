// After a move, two servers must not run the same routines. The old server says how many are on, as one whole number, and
// the restore receipt keeps that number. Text from the old server is never kept, shown or logged.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceOldServerRoutines } from "../shared/workspace-backup.ts";
import { moveInFetch } from "./workspace-backup-move-in-address.ts";
import type { RoutineManager } from "./routines.ts";
import type { MoveInSource } from "./workspace-backup-move-in.ts";

const FILE = "old-server-routines.json";
const MAX_COUNT = 1_000_000;
const MAX_ANSWER_BYTES = 1024;
const TIMEOUT_MS = 10_000;

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT ? value : null;

/** How many routines are on at this server; null when its routines file could not be read, since the list is then empty. */
export function routinesOnHere(manager: Pick<RoutineManager, "listRoutines" | "schedulerState"> | null): number | null {
  if (!manager || manager.schedulerState().unreadable) return null;
  return manager.listRoutines().filter((routine) => routine.enabled).length;
}

async function smallText(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  // Leaving the loop cancels the rest of the answer.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.length;
    if (bytes > MAX_ANSWER_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function ask(source: MoveInSource, request: typeof fetch, signal: AbortSignal): Promise<WorkspaceOldServerRoutines> {
  const response = await request(`${source.origin}/api/workspace-backup/move-out/${source.exportId}/routines`, {
    headers: { authorization: `Bearer ${source.token}`, accept: "application/json", "accept-encoding": "identity" }, signal,
  });
  const encoding = response.headers.get("content-encoding");
  if (response.status !== 200 || (encoding && encoding !== "identity")) {
    await response.body?.cancel();
    return { on: null };
  }
  const text = await smallText(response);
  const answer: unknown = text === null ? null : JSON.parse(text);
  return { on: answer && typeof answer === "object" ? count((answer as { on?: unknown }).on) : null };
}

/** Asks the old server with the export's move-out sign-in. Never rejects: every failure is `on: null`, not checked. */
export async function readOldServerRoutines(source: MoveInSource, options: { signal: AbortSignal; fetch?: typeof fetch; timeoutMs?: number }): Promise<WorkspaceOldServerRoutines> {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS)]);
  if (signal.aborted) return { on: null };
  // A name lookup does not listen to the signal, so the limit is raced against the whole question.
  const ended = new Promise<WorkspaceOldServerRoutines>((resolve) => signal.addEventListener("abort", () => resolve({ on: null }), { once: true }));
  const answer = ask(source, options.fetch ?? moveInFetch(), signal).catch(() => ({ on: null }));
  return await Promise.race([answer, ended]);
}

/** Undefined for a restore that was not a move; a damaged value counts as not checked. */
export function cleanOldServerRoutines(value: unknown): WorkspaceOldServerRoutines | undefined {
  if (value === undefined || value === null) return undefined;
  return { on: typeof value === "object" ? count((value as { on?: unknown }).on) : null };
}

export function recordOldServerRoutines(job: string, value: WorkspaceOldServerRoutines): void {
  writeFileSync(join(job, FILE), JSON.stringify(cleanOldServerRoutines(value)), { mode: 0o600 });
}

export function readRecordedOldServerRoutines(job: string): WorkspaceOldServerRoutines | undefined {
  let text: string;
  try { text = readFileSync(join(job, FILE), "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : { on: null }; }
  try { return cleanOldServerRoutines(JSON.parse(text)) ?? { on: null }; } catch { return { on: null }; }
}
