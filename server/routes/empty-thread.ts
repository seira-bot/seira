import { isUntitledTitle } from "../thread-title.ts";

interface ThreadFacts {
  title: string;
  titleFromFirstMessage?: true;
  archivedAt?: number;
  pinned?: boolean;
  routineRunId?: string;
  openedBy?: unknown;
  closedBy?: unknown;
  shared?: true;
  sharedWith?: unknown;
  sharedChat?: true;
  outside?: true;
  botApi?: true;
  whatsapp?: true;
}

/** True only when nothing in the thread is worth keeping: the automatic clean-up of a "+ New thread" deletes only these. */
export function threadIsDisposable(thread: ThreadFacts, state: { messages: number; busy: boolean; queued: boolean }): boolean {
  if (state.messages > 0 || state.busy || state.queued) return false;
  if (!isUntitledTitle(thread.title) || thread.titleFromFirstMessage) return false;
  if (thread.archivedAt !== undefined || thread.pinned || thread.routineRunId || thread.openedBy || thread.closedBy) return false;
  return !(thread.shared || thread.sharedWith || thread.sharedChat || thread.outside || thread.botApi || thread.whatsapp);
}
