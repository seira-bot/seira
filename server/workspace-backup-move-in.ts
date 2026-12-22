// The new server's side of moving a server in. It pulls one finished export from the old server with that export's
// move-out sign-in, resumes after a broken connection, and accepts the file only when its SHA-256 matches. The sign-in
// stays in memory: it goes to the old server's origin and nowhere else, never to disk, to a log or into an error text.
import { createHash } from "node:crypto";
import { createReadStream, statfsSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { PublicError } from "./public-error.ts";
import { MoveInAddressError, moveInFetch } from "./workspace-backup-move-in-address.ts";
import { sizeText, type FreeSpace } from "./workspace-backup-space.ts";

const MARGIN_BYTES = 64 * 1024 ** 2;
/** Tries in a row that bring no new bytes. */
const MAX_IDLE_TRIES = 6;
/** All connections of one pull, so a source that sends a few bytes per connection cannot keep it going. */
const MAX_CONNECTIONS = 200;
const FIRST_WAIT_MS = 1_000;
const MAX_WAIT_MS = 30_000;
const IDLE_MS = 60_000;

const TEXT = {
  ended: "The old server no longer offers this backup. Start the move again on the old server.",
  noRange: "The old server did not send this backup in a form that can be checked. Update Seira on the old server and try again.",
  tooLarge: "The backup on the old server is larger than this server accepts.",
  changed: "The backup changed on the old server during the move. Start the move again on the old server.",
  hash: "The backup that arrived does not match the one on the old server, so it was deleted. Try the move again.",
  unreachable: "The connection to the old server kept breaking, so the move stopped. Check that the old server is running and try again.",
  save: "The backup could not be saved on this server. Check its free disk space and try again.",
  stopped: "The move was stopped.",
};

/** A failure that another try cannot repair. */
class MoveInStop extends PublicError {}

export interface MoveInSource {
  /** The old server's origin, from `moveInSourceOrigin`. */
  origin: string;
  exportId: string;
  token: string;
  /** SHA-256 of the encrypted export, as the old server reported it when the export was made. */
  sha256: string;
}

export interface MoveInPullOptions {
  /** A new file. The caller deletes it when the pull fails. */
  file: string;
  maxBytes: number;
  signal: AbortSignal;
  onProgress?: (received: number, total: number) => void;
  fetch?: typeof fetch;
  statfs?: FreeSpace;
  firstWaitMs?: number;
  idleMs?: number;
}

/** Where the answer starts and how large the whole file is. */
function answered(response: Response): { start: number; total: number } | null {
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding !== "identity") return null;
  let start = 0;
  let total: number;
  if (response.status === 206) {
    const range = /^bytes (\d+)-\d+\/(\d+)$/u.exec(response.headers.get("content-range") ?? "");
    if (!range) return null;
    start = Number(range[1]);
    total = Number(range[2]);
  } else {
    total = Number(response.headers.get("content-length") ?? NaN);
  }
  return Number.isSafeInteger(start) && Number.isSafeInteger(total) && total > 0 ? { start, total } : null;
}

function assertRoom(directory: string, bytes: number, statfs: FreeSpace): void {
  let free: number;
  try {
    const stats = statfs(directory);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch { return; }
  const needed = bytes + MARGIN_BYTES;
  if (!Number.isFinite(free) || free >= needed) return;
  throw new MoveInStop(`This backup needs about ${sizeText(needed)} of free disk space here, and ${sizeText(free)} is free. Free some space and try again.`, 507);
}

async function writeAll(handle: FileHandle, chunk: Uint8Array, position: number): Promise<void> {
  try {
    for (let done = 0; done < chunk.length;) {
      done += (await handle.write(chunk, done, chunk.length - done, position + done)).bytesWritten;
    }
  } catch { throw new MoveInStop(TEXT.save, 507); }
}

async function fileSha256(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file, { signal })) hash.update(block as Buffer);
  return hash.digest("hex");
}

/** Pulls the export into `options.file` and checks it. Rejects with a PublicError for every failure it knows. */
export async function pullMoveInBackup(source: MoveInSource, options: MoveInPullOptions): Promise<{ bytes: number }> {
  const { signal } = options;
  const request = options.fetch ?? moveInFetch();
  const idleMs = options.idleMs ?? IDLE_MS;
  const url = `${source.origin}/api/workspace-backup/download/${source.exportId}`;
  const handle = await open(options.file, "wx", 0o600);
  let received = 0;
  let total: number | undefined;

  const connect = async (): Promise<void> => {
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(), idleMs);
    try {
      const response = await request(url, {
        headers: { authorization: `Bearer ${source.token}`, range: `bytes=${received}-`, "accept-encoding": "identity" },
        signal: AbortSignal.any([signal, idle.signal]),
      });
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel();
        if ([401, 403, 404, 410].includes(response.status)) throw new MoveInStop(TEXT.ended, 410);
        if (response.status === 416) throw new MoveInStop(TEXT.changed, 409);
        throw new Error(`the old server answered ${response.status}`);
      }
      const answer = answered(response);
      const refuse = async (text: string, status: number) => { await response.body?.cancel(); throw new MoveInStop(text, status); };
      if (!answer || !response.body || (answer.start !== received && answer.start !== 0)) return await refuse(TEXT.noRange, 502);
      if (total !== undefined && answer.total !== total) return await refuse(TEXT.changed, 409);
      if (answer.total > options.maxBytes) return await refuse(TEXT.tooLarge, 413);
      if (total === undefined) {
        try { assertRoom(dirname(options.file), answer.total, options.statfs ?? statfsSync); }
        catch (error) { await response.body.cancel(); throw error; }
        total = answer.total;
      }
      // A proxy that drops the Range header sends the file from its start again.
      received = answer.start;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        timer.refresh();
        if (received + chunk.length > total) throw new MoveInStop(TEXT.changed, 409);
        await writeAll(handle, chunk, received);
        received += chunk.length;
        options.onProgress?.(received, total);
      }
    } finally { clearTimeout(timer); }
  };

  try {
    let best = 0;
    let idleTries = 0;
    for (let connections = 1; ; connections += 1) {
      try {
        await connect();
      } catch (error) {
        if (signal.aborted) throw new MoveInStop(TEXT.stopped, 409);
        if (error instanceof MoveInStop) throw error;
        // A name that stops resolving for a moment is a broken connection; any other address refusal is final.
        if (error instanceof MoveInAddressError && (error.rule !== "not-found" || total === undefined)) throw new MoveInStop(error.message);
      }
      if (total !== undefined && received === total) break;
      idleTries = received > best ? 0 : idleTries + 1;
      best = Math.max(best, received);
      if (idleTries >= MAX_IDLE_TRIES || connections >= MAX_CONNECTIONS) throw new MoveInStop(TEXT.unreachable, 502);
      const wait = Math.min((options.firstWaitMs ?? FIRST_WAIT_MS) * 2 ** idleTries, MAX_WAIT_MS);
      try { await sleep(wait, undefined, { signal, ref: false }); } catch { throw new MoveInStop(TEXT.stopped, 409); }
    }
  } finally { await handle.close(); }

  let actual: string;
  try { actual = await fileSha256(options.file, signal); }
  catch { throw new MoveInStop(signal.aborted ? TEXT.stopped : TEXT.save, signal.aborted ? 409 : 507); }
  if (actual !== source.sha256) throw new MoveInStop(TEXT.hash, 422);
  return { bytes: received };
}
