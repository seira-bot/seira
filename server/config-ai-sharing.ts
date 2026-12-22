import { z } from "zod";

import type { AccountRotation } from "../shared/limit-backup.ts";
import type { ModelSelection } from "../shared/wire.ts";
import { aiPoolSchema, type AiPoolConfig } from "./ai-pool.ts";
import { automaticRecoverySchema, laterRecoveryBackupsSchema } from "./model-selection-schema.ts";
import { savedCodexResetsSchema, type SavedCodexResetsConfig } from "./saved-resets-config.ts";

/** The parts of config.json that say which AI answers when another one cannot, or how AIs share work. */
export interface AiSharingConfig {
  /** Off by default; before any work starts, `backup` and then each of `automaticRecoveryLaterBackups` is tried once.
   * Later backups without a `backup` stay stored, unused. */
  automaticRecovery?: { enabled: boolean; backup?: ModelSelection };
  automaticRecoveryLaterBackups?: ModelSelection[];
  aiPool?: AiPoolConfig;
  /** Work a usage limit cut off carries on by itself once the limit resets. On unless false. */
  continueAfterLimit?: { enabled: boolean };
  /** Off by default. On, a conversation at a usage limit moves to another account of the same service, which can break the
   * provider's terms. Counts only with `accepted`: the version of the warning the person agreed to. */
  accountRotation?: AccountRotation;
  /** Bots may use a saved Codex reset, always leaving `keep`. Off unless true. */
  savedCodexResets?: SavedCodexResetsConfig;
}

export const aiSharingShape = {
  automaticRecovery: automaticRecoverySchema.optional(),
  /** Tried in order after `automaticRecovery.backup`; see laterRecoveryBackupsSchema. */
  automaticRecoveryLaterBackups: laterRecoveryBackupsSchema.optional(),
  aiPool: aiPoolSchema.optional(),
  continueAfterLimit: z.object({ enabled: z.boolean() }).strict().optional(),
  accountRotation: z.object({ enabled: z.boolean(), accepted: z.number().int().optional() }).optional(),
  savedCodexResets: savedCodexResetsSchema.optional(),
};

/** Replaces each section whole, so clearing a backup cannot revive the old selection. */
export function saveAiSharing(disk: Record<string, unknown>, patch: { [Key in keyof typeof aiSharingShape]?: unknown }): void {
  for (const key of Object.keys(aiSharingShape) as Array<keyof typeof aiSharingShape>) if (patch[key] !== undefined) disk[key] = patch[key];
}
