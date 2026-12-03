export const ADD_WINDOW_MS = 15 * 60_000;
const MAX_GRANTS = 1000;

export function createPasskeyEnrollment(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const grants = new Map<string, number>();
  const prune = () => {
    const at = now();
    for (const [id, given] of grants) {
      if (at - given >= ADD_WINDOW_MS) grants.delete(id);
      else break;
    }
  };
  return {
    give(sessionId: string): void {
      prune();
      grants.delete(sessionId);
      while (grants.size >= MAX_GRANTS) grants.delete(grants.keys().next().value as string);
      grants.set(sessionId, now());
    },
    has(sessionId: string): boolean {
      prune();
      return grants.has(sessionId);
    },
  };
}

export type PasskeyEnrollment = ReturnType<typeof createPasskeyEnrollment>;
