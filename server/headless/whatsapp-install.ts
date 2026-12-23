import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

import { WHATSAPP_MAX_BUILD_BYTES } from "../whatsapp/release.ts";
import { EXIT, HeadlessError, usageError } from "./args.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";

/** Reads one plain file. A link, a pipe or a device is refused, and the checks and the read use the same open file. */
export async function readPlainFile(path: string, maxBytes: number): Promise<Buffer> {
  const refused = (why: string) => usageError(`${path} ${why}`);
  // Windows has neither flag, and Node leaves them undefined there, so a link is also looked for by name.
  if ((await lstat(path).catch(() => null))?.isSymbolicLink()) throw refused("is a link; give the file itself");
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags).catch((error: NodeJS.ErrnoException) => {
    throw refused(error.code === "ELOOP" ? "is a link; give the file itself" : `could not be read (${error.code ?? "error"})`);
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw refused("is not a file");
    if (info.size === 0) throw refused("is empty");
    if (info.size > maxBytes) throw refused("is too large");
    const bytes = Buffer.alloc(info.size);
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return bytes.subarray(0, read);
  } finally {
    await handle.close();
  }
}

export async function whatsappInstallVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const path = ctx.positionals[0]?.trim();
  if (!path) throw usageError("name the file: seira whatsapp install FILE");
  const bytes = await readPlainFile(path, WHATSAPP_MAX_BUILD_BYTES);
  const client = await ctx.client();
  const response = await client.raw("/api/whatsapp/install/file", {
    method: "POST", headers: { "content-type": "application/octet-stream" }, body: new Uint8Array(bytes), stream: true, signal: AbortSignal.timeout(5 * 60_000),
  });
  const text = await response.text();
  if (response.status === 404) throw new HeadlessError("WhatsApp is not available on this server", EXIT.failed);
  if (!response.ok) throw Object.assign(new Error(`Seira API error (${response.status}): ${text || response.statusText}`), { status: response.status });
  return { result: { ok: true, installed: true }, exitCode: EXIT.done, human: ["WhatsApp is installed."] };
}
