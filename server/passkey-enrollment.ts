export const ADD_WINDOW_MS = 15 * 60_000;
const MAX_GRANTS = 1000;

/** The verified account that an email code opened a session for. */
export interface EnrollmentOwner {
  email: string;
  userId?: string | undefined;
}

interface Grant {
  given: number;
  address: string;
  account: string;
}

const ownerKey = (owner: EnrollmentOwner) => ({ address: owner.email.trim().toLowerCase(), account: owner.userId ?? "" });

export function createPasskeyEnrollment(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const grants = new Map<string, Grant>();
  const prune = () => {
    const at = now();
    for (const [id, grant] of grants) {
      if (at - grant.given >= ADD_WINDOW_MS) grants.delete(id);
      else break;
    }
  };
  const endOthers = (owner: EnrollmentOwner): void => {
    const { address, account } = ownerKey(owner);
    for (const [id, grant] of grants) if (grant.address === address && grant.account !== account) grants.delete(id);
  };
  return {
    /** Ends the grants of every other account for this address. */
    endOthers,
    /** Grants of another account for the same address end here. */
    give(sessionId: string, owner: EnrollmentOwner): void {
      prune();
      endOthers(owner);
      const { address, account } = ownerKey(owner);
      grants.delete(sessionId);
      while (grants.size >= MAX_GRANTS) grants.delete(grants.keys().next().value as string);
      grants.set(sessionId, { given: now(), address, account });
    },
    has(sessionId: string, owner: EnrollmentOwner): boolean {
      prune();
      const grant = grants.get(sessionId);
      const { address, account } = ownerKey(owner);
      return grant !== undefined && grant.address === address && grant.account === account;
    },
  };
}

export type PasskeyEnrollment = ReturnType<typeof createPasskeyEnrollment>;
