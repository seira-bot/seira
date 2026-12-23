/** Who can open an Estate: only the people invited to it, the team, or anyone with the link (view only). */
export const ESTATE_ACCESS = ["invited", "team", "link"] as const;
export type EstateAccess = (typeof ESTATE_ACCESS)[number];

/** The access in an answer of the hosted service, or null for one this version does not know. An answer that names none
 * comes from a service that only has links anyone can open. */
export function readEstateAccess(value: unknown): EstateAccess | null {
  if (value === undefined) return "link";
  return ESTATE_ACCESS.find((access) => access === value) ?? null;
}

/** Who can open an Estate that a self-hosted server serves itself: anyone on the tailnet, or anyone with the link. */
export type OwnEstateAudience = "tailnet" | "link";
