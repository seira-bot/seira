export type SkillFinding = "oversized" | "duplicate" | "conflict" | "unused" | "scheduled" | "unknown";
export type SkillVersion = { id: string; at: number; sha256: string; archived: boolean };
export interface SkillUsage {
  calls: number;
  passed: number;
  failed: number;
  lastUsed?: number;
}
export interface WorkshopEntry extends SkillUsage {
  legacyUsage?: SkillUsage;
  canRate?: boolean;
  revision?: string;
  name: string;
  sha256: string;
  locked: boolean;
  pinned: boolean;
  shared: boolean;
  archived: boolean;
  history: SkillVersion[];
  findings: SkillFinding[];
  related?: string[];
}
export interface SkillDraft {
  canApprove?: boolean;
  tested?: boolean;
  id: string;
  name: string;
  at: number;
  before: string;
  after: string;
  reason: string;
  recipients: string[];
  scope: "bot" | "project" | "team";
  project?: string;
  warnings: string[];
  references?: string[];
}
export interface WorkshopView {
  drafts: SkillDraft[];
  projects: {id:string;project:string;name:string;skillMd:string}[];
  skills: WorkshopEntry[];
}
export type WorkshopAction =
  | { action: "removeProject"; id: string }
  | { action: "outcome"; name: string; sha256: string; passed: boolean }
  | { action: "approve" | "reject"; id: string }
  | { action: "pin" | "lock"; name: string; value: boolean; sha256: string }
  | { action: "restore"; name: string; versionId: string; sha256: string; revision?: string }
  | { action: "archive"; name: string; sha256: string; revision?: string }
  | { action: "compact" | "share"; name: string; sha256: string }
  | { action: "merge"; name: string; other: string; sha256: string }
  | { action: "evaluate"; id: string; cases: { input: string; shouldTrigger: boolean; required: string[]; baseline: string; candidate: string }[] };
export interface WorkshopEvaluation {
  baselinePassed: number;
  candidatePassed: number;
  total: number;
  regressions: string[];
  improved: boolean;
}
