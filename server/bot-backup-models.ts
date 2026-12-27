import type { ProviderRegistry } from "./harness/registry.ts";

export interface BackupModel { instanceId: string; model: string }

const MAX_BACKUP_MODELS = 5;
const SHAPE = "fallback must be a list of up to five { instanceId, model } entries";

/** A bot's backup models as sent, in order. The same model twice counts once. */
export function checkedBackupModels(raw: unknown, registry: Pick<ProviderRegistry, "get">): { ok: true; chain: BackupModel[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length > MAX_BACKUP_MODELS) return { ok: false, error: SHAPE };
  const chain: BackupModel[] = [];
  for (const entry of raw as unknown[]) {
    const row = entry && typeof entry === "object" ? (entry as { instanceId?: unknown; model?: unknown }) : null;
    if (!row || typeof row.instanceId !== "string" || !/^[\w.-]+$/.test(row.instanceId) || typeof row.model !== "string" || !row.model.trim() || row.model.length > 500) {
      return { ok: false, error: SHAPE };
    }
    if (!registry.get(row.instanceId)) return { ok: false, error: `fallback engine "${row.instanceId}" is not available` };
    const model = row.model.trim();
    if (!chain.some((seen) => seen.instanceId === row.instanceId && seen.model === model)) chain.push({ instanceId: row.instanceId, model });
  }
  return { ok: true, chain };
}

export function addsBackupModel(before: readonly BackupModel[] | undefined, after: readonly BackupModel[] | undefined): boolean {
  return after?.some((candidate) => !before?.some((previous) => previous.instanceId === candidate.instanceId && previous.model === candidate.model)) ?? false;
}

/** true and false override the workspace's choice; null follows it. */
export function checkedCacheKeepWarm(raw: unknown): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  return raw === null || typeof raw === "boolean" ? { ok: true, value: raw ?? undefined } : { ok: false, error: "cacheKeepWarm must be true, false or null" };
}
