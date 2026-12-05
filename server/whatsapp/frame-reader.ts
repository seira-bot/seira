import { WA_MAX_FRAME_BYTES } from "../../shared/whatsapp-wire.ts";

export type FramerError = "too_large" | "invalid_utf8";

export interface LineFramer {
  /**
   * Adds bytes and returns the complete lines. A line is the bytes up to "\n", at most
   * `WA_MAX_FRAME_BYTES`. After an error the framer returns nothing more.
   */
  push(chunk: Uint8Array): { frames: string[]; error?: FramerError };
}

/** Splits a byte stream into lines with a bound on the bytes that it keeps. */
export function createLineFramer(maxBytes: number = WA_MAX_FRAME_BYTES): LineFramer {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let held: Buffer = Buffer.alloc(0);
  let failed: FramerError | undefined;
  return {
    push(chunk) {
      if (failed) return { frames: [], error: failed };
      held = held.length === 0 ? Buffer.from(chunk) : Buffer.concat([held, chunk]);
      const frames: string[] = [];
      let start = 0;
      for (;;) {
        const end = held.indexOf(0x0a, start);
        if (end === -1) break;
        if (end - start > maxBytes) return fail("too_large", frames);
        let line = held.subarray(start, end);
        if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
        try {
          frames.push(decoder.decode(line));
        } catch {
          return fail("invalid_utf8", frames);
        }
        start = end + 1;
      }
      held = held.subarray(start);
      if (held.length > maxBytes) return fail("too_large", frames);
      return { frames };
    },
  };

  function fail(error: FramerError, frames: string[]) {
    failed = error;
    held = Buffer.alloc(0);
    return { frames, error };
  }
}
