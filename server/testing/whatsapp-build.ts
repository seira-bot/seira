import { createHash } from "node:crypto";

import { WHATSAPP_RELEASE_PREFIX, type WhatsAppRelease, type WhatsAppTarget } from "../whatsapp/release.ts";

export const sha256Of = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/** A manifest that pins `bytes` as version `version` for one system. */
export function releaseOf(
  bytes: Uint8Array | string,
  { version = "1.2.0", target = "linux-x64" as WhatsAppTarget, previous = [] as { version: string; bytes: Uint8Array | string }[] } = {},
): WhatsAppRelease {
  return {
    format: 1,
    version,
    builds: { [target]: { url: `${WHATSAPP_RELEASE_PREFIX}wa-${version}/seira-wa-${target}`, sha256: sha256Of(bytes), bytes: Buffer.byteLength(bytes) } },
    previous: { [target]: previous.map((entry) => ({ version: entry.version, sha256: sha256Of(entry.bytes) })) },
  };
}

export async function* inChunks(bytes: Uint8Array | string, size = 7): AsyncGenerator<Uint8Array> {
  const all = Buffer.from(bytes as string);
  for (let at = 0; at < all.length; at += size) yield all.subarray(at, at + size);
}
