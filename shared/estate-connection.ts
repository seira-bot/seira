/** Why the last connection or request is over. A new approval is needed after each of them. */
export const ESTATE_ENDED = ["denied", "code_expired", "starter_left", "not_saved", "failed", "idle", "max_age", "reused", "revoked"] as const;
export type EstateEnded = (typeof ESTATE_ENDED)[number];

export type EstateConnectionStatus =
  | { state: "unavailable" }
  | { state: "none" }
  /** `code` only for the session that asked for it. */
  | { state: "pending"; expiresAt: number; code?: { userCode: string; verificationUrl: string; warning: string } }
  | { state: "connected"; approvedAt: number; endsAt: number }
  | { state: "ended"; reason: EstateEnded };
