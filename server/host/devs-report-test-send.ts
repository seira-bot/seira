import type { DevsReports } from "./devs-reports.ts";

/** "Send report" as a client sends it: with the digest of the text that client has just read. */
export const sendShown = (reports: Pick<DevsReports, "viewDraft" | "sendDraft">, id: string, person: string) =>
  reports.sendDraft(id, person, reports.viewDraft(id, person)?.digest);
