// Wire shape of GET /api/plan-usage/history: the highest use seen in each plan window that the period touches.

export type PlanHistoryKind = "fiveHour" | "weekly";

export interface PlanHistoryWindow {
  /** The engine whose plan this is, and its name when last read. */
  provider: string;
  name: string;
  driver: string;
  kind: PlanHistoryKind;
  /** When the window resets (or reset): it covers the five hours or seven days before. */
  resetsAt: string;
  /** The highest used percent read in the window, 0 to 100. */
  peakPercent: number;
  /** When usage was last read in this window. */
  seenAt: string;
}

export interface PlanHistory {
  from: string;
  to: string;
  windows: PlanHistoryWindow[];
}
