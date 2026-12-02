// One bot's protected skills.json: parsed strictly, and never replaced while it does not parse.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { githubSkillOriginSchema, skillFolderRecordSchema } from "./skill-folder.ts";
import type { SkillManifest } from "./skills.ts";
import { isSkillName } from "../shared/skill-md.ts";

const skillManifestEntrySchema = z.object({
  description: z.string(),
  enabled: z.boolean(),
  source: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  importedAt: z.string(),
  license: z.string().optional(),
  compatibility: z.string().optional(),
  warnings: z.array(z.string()),
  skippedFiles: z.array(z.string()),
  referencesSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  ...skillFolderRecordSchema,
  github: githubSkillOriginSchema.optional(),
  appliedStageId: z.string().optional(),
  storageRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  package: z.object({
    installId: z.string().regex(/^[a-f0-9]{32}$/),
    key: z.string().min(1).max(64),
    release: z.string().min(1).max(40),
    r: z.string().regex(/^[a-f0-9]{64}$/),
    w: z.string().regex(/^[a-f0-9]{64}$/),
    via: z.literal("preset").optional(),
  }).optional(),
});
const skillManifestSchema = z.record(z.string(), skillManifestEntrySchema);

export const DAMAGED_SKILL_MANIFEST =
  "this bot's skill records can't be read, so nothing was changed. Restore the file the server log names from a backup, or remove it to start over.";
const reportedDamage = new Set<string>();

/** Larger than any real manifest; a bigger workspace copy counts as damaged, not as empty. */
export const SKILL_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;

export function manifestFromText(text: string): SkillManifest | null {
  try {
    const result = skillManifestSchema.safeParse(JSON.parse(text));
    if (!result.success) return null;
    const manifest: SkillManifest = {};
    for (const [name, entry] of Object.entries(result.data)) {
      if (isSkillName(name)) manifest[name] = entry;
    }
    return manifest;
  } catch {
    return null;
  }
}

export function manifestFromFile(path: string): SkillManifest | null {
  try {
    return manifestFromText(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** The path goes to the server log once; the bot and the person get only the recovery step. */
export function damagedManifestError(path: string): string {
  if (!reportedDamage.has(path)) {
    reportedDamage.add(path);
    console.warn(`[skills] ${path} does not parse; skill changes for this bot are refused until it is restored or removed`);
  }
  return DAMAGED_SKILL_MANIFEST;
}

/** The cause goes to the server log; the caller gets a message without paths. */
export function manifestWriteFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === DAMAGED_SKILL_MANIFEST) return message;
  console.warn(`[skills] could not save skill records: ${message}`);
  return "the skill records could not be saved, so nothing was changed. Try again.";
}

/** Security invariant: a manifest that does not parse is never overwritten, so no write drops the entries it still holds. */
export function writeManifestFile(path: string, manifest: SkillManifest): void {
  if (existsSync(path) && !manifestFromFile(path)) throw new Error(damagedManifestError(path));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}
