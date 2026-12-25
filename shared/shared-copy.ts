import type { EstateAccess, OwnEstateAudience } from "./estate-access.ts";

/** The document or sheet of a chat that a shared page is a copy of. */
export interface CopyOrigin { kind: "document" | "sheet"; id: string }

export type CopyAudience = EstateAccess | OwnEstateAudience;

/** The read-only page a document or a sheet was shared as. */
export interface SharedCopy {
  pageId: string;
  url: string;
  /** The change of the original that the page shows. A higher one there means it changed since. */
  seq: number;
  sharedAt: number;
  access: CopyAudience | "unknown";
  /** The page in the person's Seira account where they choose who can open the copy. */
  shareUrl?: string;
  /** The last upload got no answer, so the page may or may not be online. */
  uncertain?: true;
}

/** GET and POST /api/documents/:id/share and /api/sheets/:id/share. */
export interface ShareState {
  /** Null while no copy is online. */
  copy: SharedCopy | null;
  /** Who a new copy can be for, the default first. Empty while this server can't publish one. */
  choices: CopyAudience[];
  /** The link of an earlier copy that this server can't change or take down. */
  elsewhere?: string;
  /** Text that looked like a password or key was hidden in the copy just made. */
  masked?: true;
  /** A private key in it has no last line, so all text after that key was hidden too. */
  cut?: true;
  /** Nothing was hidden, though the original mentions a password. */
  check?: true;
}
