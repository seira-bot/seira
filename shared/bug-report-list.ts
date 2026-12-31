/** One of the reader's own bug reports, as `GET /api/bug-reports` lists it. It never holds the report's text or diagnostics. */
export interface BugReportRow {
  id: string;
  at: number;
  title: string;
  threadId: string;
  /** The message the report hangs under; absent when the app offered it for a request that failed. */
  messageId?: string;
  /** That message is on another branch of the conversation than the one shown. */
  otherBranch?: true;
  /** `draft`: nobody sent it. `waiting`: sent, and it goes on its own later. `opened`: the person got a prefilled GitHub
   * form, and nothing says whether they submitted it. */
  state: "draft" | "waiting" | "received" | "fixed" | "opened";
  /** The release with the fix, once the team knows it. */
  fixedIn?: string;
  /** This app runs that release. */
  running?: true;
  /** The public issue's number. */
  issue?: number;
}

/** How many days the list keeps an entry, at most. */
export interface BugReportsKept {
  draftDays: number;
  sentDays: number;
}

export interface BugReportList {
  reports: BugReportRow[];
  kept: BugReportsKept;
}
