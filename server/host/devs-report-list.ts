import type { BugReportRow, BugReportsKept } from "../../shared/bug-report-list.ts";
import type { BugReportStatus } from "../../shared/devs-report-status.ts";
import { GENERIC_REPORT_TITLE } from "../devs-report.ts";
import type { Message } from "../store.ts";
import { OFFER_KEPT_MS, TRACKED_MS } from "./devs-reports-limits.ts";
import type { Draft, Queued, Tracked } from "./devs-reports-schema.ts";
import { clip } from "./text-clip.ts";

const DAY_MS = 24 * 3_600_000;
export const REPORTS_KEPT: BugReportsKept = { draftDays: OFFER_KEPT_MS / DAY_MS, sentDays: TRACKED_MS / DAY_MS };

export interface ReportListInput {
  drafts: readonly Draft[];
  outbox: readonly Queued[];
  tracked: readonly Tracked[];
  /** The reader's reaction key. */
  person: string;
  /** The reaction key of a stored person key; null: no one person may see it. */
  reactorOf(sender: string | undefined): string | null;
  activePath(threadId: string): readonly Message[];
}

const named = (title: string, words: string | undefined) => clip((title && title !== GENERIC_REPORT_TITLE ? title : words || title).split("\n")[0]!.trim(), 200);
const spot = (threadId: string, messageId: string) => `${threadId}\n${messageId}`;

/** What the team last said, from the report still followed or from the message that shows it. */
function teamSaid(said: { status: BugReportStatus["status"]; fixedIn?: string | null | undefined; running?: boolean | undefined } | undefined): Pick<BugReportRow, "state" | "fixedIn" | "running"> {
  if (said?.status !== "fixed") return { state: "received" };
  return { state: "fixed", ...(said.fixedIn ? { fixedIn: said.fixedIn } : {}), ...(said.running ? { running: true as const } : {}) };
}

/** One person's own reports, newest first. Security invariant: a row is theirs only by the key the draft or the report was
 * stored with, and it names no report text, diagnostics or digest. An answer to the team's question is not a report. */
export function listReports({ drafts, outbox, tracked, person, reactorOf, activePath }: ReportListInput): BugReportRow[] {
  const paths = new Map<string, readonly Message[]>();
  const onPath = (threadId: string, messageId: string) => {
    let path = paths.get(threadId);
    if (!path) {
      try { path = activePath(threadId); } catch { path = []; }
      paths.set(threadId, path);
    }
    return path.find((line) => line.id === messageId);
  };
  const place = (threadId: string, messageId: string | undefined) => ({ threadId, ...(messageId === undefined ? {} : { messageId, ...(onPath(threadId, messageId) ? {} : { otherBranch: true as const }) }) });
  const followed = new Map(tracked.filter((entry) => reactorOf(entry.person) === person).map((entry) => [spot(entry.threadId, entry.messageId), entry]));
  const rows: BugReportRow[] = [];
  const listed = new Set<string>();
  for (const draft of drafts) {
    if (draft.for !== person || draft.answer) continue;
    const at = draft.anchorId === undefined ? null : spot(draft.threadId, draft.anchorId);
    const entry = at === null ? undefined : followed.get(at);
    if (at !== null) listed.add(at);
    const sent = draft.state === "sent" || draft.state === "joined";
    rows.push({ id: draft.id, at: draft.at, title: named(draft.title, draft.words), ...place(draft.threadId, draft.anchorId),
      ...(sent ? teamSaid(entry ?? (draft.anchorId === undefined ? undefined : onPath(draft.threadId, draft.anchorId)?.bugReport))
        : { state: draft.state === "offer" ? "draft" as const : draft.state === "saved" ? "waiting" as const : "opened" as const }),
      ...(draft.issue ? { issue: draft.issue } : {}) });
  }
  for (const [at, entry] of followed) {
    if (!listed.has(at)) rows.push({ id: entry.reportId, at: entry.at, title: named("", entry.words), ...place(entry.threadId, entry.messageId), ...teamSaid(entry) });
  }
  for (const queued of outbox) {
    if (drafts.some((draft) => draft.id === queued.draftId) || reactorOf(queued.person) !== person) continue;
    rows.push({ id: queued.messageId, at: queued.firstAt, title: named(queued.payload.title ?? "", queued.payload.description), ...place(queued.threadId, queued.messageId), state: "waiting" });
  }
  return rows.sort((a, b) => b.at - a.at);
}
