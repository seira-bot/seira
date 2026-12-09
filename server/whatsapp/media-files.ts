import { rmSync } from "node:fs";
import { join } from "node:path";

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Deletes cached media files. A file in `wa/media/` is named by the SHA-256 of its bytes, so a name that is not 64
 * lowercase hex characters is ignored and a name can never point outside the folder.
 */
export function deleteMediaFiles(mediaDir: string, hashes: readonly string[]): void {
  for (const sha256 of hashes) if (SHA256.test(sha256)) rmSync(join(mediaDir, sha256), { force: true });
}
