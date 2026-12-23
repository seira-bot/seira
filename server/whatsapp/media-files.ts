import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const SHA256 = /^[0-9a-f]{64}$/;
const DOWNLOAD = /^[0-9a-f]{32}\.part$/;

/**
 * Deletes cached media files. A file in `wa/media/` is named by the SHA-256 of its bytes, so a name that is not 64
 * lowercase hex characters is ignored and a name can never point outside the folder.
 */
export function deleteMediaFiles(mediaDir: string, hashes: readonly string[]): void {
  for (const sha256 of hashes) if (SHA256.test(sha256)) rmSync(join(mediaDir, sha256), { force: true });
}

export type MediaFile = { sha256: string; size: number; usedAt: number };

/** The cached files. A file that disappears while this reads the folder is left out. */
export function listMediaFiles(mediaDir: string): MediaFile[] {
  const files: MediaFile[] = [];
  for (const name of readdirSync(mediaDir)) {
    if (!SHA256.test(name)) continue;
    const stat = lstatSync(join(mediaDir, name), { throwIfNoEntry: false });
    if (stat?.isFile()) files.push({ sha256: name, size: stat.size, usedAt: stat.mtimeMs });
  }
  return files;
}

/** Deletes the files of downloads that never ended. */
export function deleteUnfinishedDownloads(mediaDir: string): void {
  for (const name of readdirSync(mediaDir)) if (DOWNLOAD.test(name)) rmSync(join(mediaDir, name), { force: true });
}

export type FileCheck = "ok" | "missing" | "too_large" | "wrong_hash";

/** Reads a file and compares the bytes with `sha256`. It stops at the first byte past `maxBytes`. */
export async function checkFile(path: string, sha256: string, maxBytes: number): Promise<FileCheck> {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return "missing";
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) return "too_large";
    hash.update(chunk);
  }
  return hash.digest("hex") === sha256 ? "ok" : "wrong_hash";
}
