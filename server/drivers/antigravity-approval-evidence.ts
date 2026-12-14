import type { ApprovalMode } from "../../shared/approval-mode.ts";

/** One runtime release on which one approval level was checked. Only Ask and Edits need a row: Full access has its own
 * rule in antigravity.ts. */
export interface AntigravityApprovalEvidence {
  /** The runtime version the check was made on, as the runtime reports it. A row never covers another version. */
  version: string;
  level: Extract<ApprovalMode, "ask" | "edits">;
  /** The session mode id the runtime offers for this level on this version. */
  mode: string;
  /** Where the recording or log is (a public URL or a path in this repository). Without it a row is not valid.
   * Ask: it shows the runtime asks before a file edit and before a command.
   * Edits: it shows the runtime edits without asking and asks before a command. */
  evidence: string;
}

/** Add a row only after the recording or log exists for that exact release and level. A new runtime release
 * has no row until someone checks it, so a turn on Ask or Edits stops before the prompt. */
export const ANTIGRAVITY_APPROVAL_EVIDENCE: readonly AntigravityApprovalEvidence[] = [];

/** The session mode to send for Ask or Edits on this runtime version, or null when no row covers this version and
 * level, or when the session does not offer the checked mode. */
export function antigravityTrustedMode(
  version: string | null | undefined,
  approvalMode: ApprovalMode | undefined,
  offered: readonly string[],
  table: readonly AntigravityApprovalEvidence[] = ANTIGRAVITY_APPROVAL_EVIDENCE,
): string | null {
  if (!version || (approvalMode !== "ask" && approvalMode !== "edits")) return null;
  const row = table.find((entry) => entry.version === version && entry.level === approvalMode && entry.evidence.trim() !== "");
  return row && offered.includes(row.mode) ? row.mode : null;
}
