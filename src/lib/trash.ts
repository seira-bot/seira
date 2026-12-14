import { t } from "@/lib/i18n";
import { showToast } from "@/lib/power";
import { api, type Action, type BotAnnouncement, type Group } from "@/state/store";

export const TRASH_DAY_MS = 86_400_000;
const TRASH_UNDO_MS = 8000;

export type TrashOwner = { kind: "bot" | "room"; ownerId: string };

export interface TrashedThread extends TrashOwner {
  ownerName: string;
  task: { threadId: string; title?: string; trashedAt?: number };
  purgeAt: number;
}

type Patch = (action: Action) => void;
type OwnerResponse = { bot?: BotAnnouncement; group?: Partial<Group> & { id: string } };

/** Whole days left, rounded up, and never less than one. */
export const trashDaysLeft = (purgeAt: number, now: number): number => Math.max(1, Math.ceil((purgeAt - now) / TRASH_DAY_MS));

const threadPath = (owner: TrashOwner, threadId: string, action: "restore" | "permanent"): string =>
  `/api/${owner.kind === "bot" ? "bots" : "groups"}/${owner.ownerId}/tasks/${threadId}/${action}`;

function applyOwner(response: OwnerResponse | undefined, dispatch: Patch): void {
  if (response?.bot) dispatch({ type: "botPatched", bot: response.bot });
  if (response?.group) dispatch({ type: "groupPatched", group: response.group });
}

export async function restoreTrashedThread(owner: TrashOwner, threadId: string, dispatch: Patch): Promise<void> {
  applyOwner(await api<OwnerResponse>(threadPath(owner, threadId, "restore"), { method: "POST" }), dispatch);
}

export async function deleteTrashedThread(owner: TrashOwner, threadId: string, dispatch: Patch): Promise<void> {
  applyOwner(await api<OwnerResponse>(threadPath(owner, threadId, "permanent"), { method: "DELETE" }), dispatch);
}

export const listTrashedThreads = async (): Promise<TrashedThread[]> => (await api<{ threads: TrashedThread[] }>("/api/trash")).threads;

/** Says that threads went to the Trash and gives a short window to put them back. */
export function offerTrashUndo(owner: TrashOwner, threadIds: readonly string[], dispatch: Patch): void {
  if (threadIds.length === 0) return;
  const undo = async () => {
    let failed = false;
    for (const threadId of threadIds) {
      try { await restoreTrashedThread(owner, threadId, dispatch); } catch { failed = true; }
    }
    if (failed) showToast(t("task.trash.undoFailed"));
  };
  showToast(t("task.trash.moved"), { ttl: TRASH_UNDO_MS, actions: [{ label: t("common.undo"), quiet: true, run: () => void undo() }] });
}
