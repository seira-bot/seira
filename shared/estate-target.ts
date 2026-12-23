import type { OwnEstateAudience } from "./estate-access.ts";

/** Where a self-hosted server puts a new Estate: on itself, or at a Seira link. */
export const ESTATE_TARGETS = ["server", "link"] as const;
export type EstateTarget = (typeof ESTATE_TARGETS)[number];

export interface EstateTargetStatus {
  /** The address this server serves its own Estates at; null while that is off. */
  server: { address: string; audience: OwnEstateAudience } | null;
  /** Seira links work here now: the server is connected and can publish over that connection. */
  link: boolean;
  /** Null when nothing works, or when the way an admin chose does not work now. */
  target: EstateTarget | null;
  chosen: EstateTarget | null;
  /** A choice was saved and can't be read, so new Estates wait for a new one. */
  lost: boolean;
}
