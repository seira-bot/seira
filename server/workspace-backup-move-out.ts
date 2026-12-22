// The old server's side of moving a server out. A person who made a backup export here may hand a new server one sign-in
// that reads that export and nothing else, so the new server can pull the file itself. The sign-in ends when the export
// goes, never renews, and `moveOutRefusal` keeps it to two reads of its own export: the download, and how many routines are
// on here.
import type { SessionRecord } from "./sessions.ts";

const DOWNLOAD = /^\/api\/workspace-backup\/download\/([\w-]+)$/u;
const ROUTINES = /^\/api\/workspace-backup\/move-out\/([\w-]+)\/routines$/u;

/** Why a move-out sign-in may not make this request; null when it may. */
export function moveOutRefusal(session: Pick<SessionRecord, "moveOut">, method: string, path: string): string | null {
  const exportId = session.moveOut;
  if (!exportId) return null;
  const named = (DOWNLOAD.exec(path) ?? ROUTINES.exec(path))?.[1];
  return method === "GET" && named === exportId ? null : "This sign-in only reads one backup file.";
}
