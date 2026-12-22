import type { ReadableStreamReadResult } from "node:stream/web";

import { PublicError } from "./public-error.ts";

const UNREACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
/** Answers that refuse before any work: no access, no credit, or rate limited. */
export const NOT_STARTED_STATUSES: ReadonlySet<number> = new Set([401, 402, 403, 429]);

/** `neverStarted` lets the backup provider run, so it is true only when no image can have been made or charged. */
export function failImage(message: string, status: number, neverStarted = false): never {
  throw Object.assign(new PublicError(message, status), { neverStarted });
}

/** A provider accepted the job before it failed, so the spending limits count it as an image. */
export function mayBeCharged(error: unknown): boolean {
  return (error as { mayBeCharged?: unknown } | null)?.mayBeCharged === true;
}

export function unreached(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && UNREACHED_CODES.has(code);
}

/** The body is untrusted, so the byte cap here is the real memory boundary. */
export async function boundedImageBody(response: Response, maxBytes: number): Promise<Buffer> {
  const advertised = Number(response.headers.get("content-length"));
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    await response.body?.cancel().catch(() => {});
    failImage("Generated image exceeded the response limit", 502);
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        failImage("Could not read the generated image response", 502);
      }
      const { done, value } = chunk;
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        failImage("Generated image exceeded the response limit", 502);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}
