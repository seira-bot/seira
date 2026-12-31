/** A thread's state as the app knows it: one at a time. Failed is read from the thread's last message. */
export type ThreadStatus = "running" | "waiting" | "queued" | "idle" | "closed" | "failed";

export interface ThreadSignals {
  waiting: boolean;
  running: boolean;
  queued: boolean;
  failed: boolean;
  closed: boolean;
}

export function threadStatus(signals: ThreadSignals): ThreadStatus {
  if (signals.waiting) return "waiting";
  if (signals.running) return "running";
  if (signals.queued) return "queued";
  if (signals.failed) return "failed";
  return signals.closed ? "closed" : "idle";
}

/** Waiting on you and Failed: the person has to act. */
export const needsYou = (status: ThreadStatus): boolean => status === "waiting" || status === "failed";

/** Running and Queued: the bot is on it. */
export const inProgress = (status: ThreadStatus): boolean => status === "running" || status === "queued";

export type PanelSection = "pinned" | "needsYou" | "inProgress" | "recent" | "archived" | "snoozed";

export const PANEL_SECTIONS = ["pinned", "needsYou", "inProgress", "recent"] as const satisfies readonly PanelSection[];

/** The one list a thread sits in: Archived and Snoozed first, then Pinned, then by its state. */
export function panelSection(thread: { archived: boolean; snoozed: boolean; pinned: boolean; status: ThreadStatus }): PanelSection {
  if (thread.archived) return "archived";
  if (thread.snoozed) return "snoozed";
  if (thread.pinned) return "pinned";
  if (needsYou(thread.status)) return "needsYou";
  return inProgress(thread.status) ? "inProgress" : "recent";
}
