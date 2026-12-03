/** A process kept warm for a room still holds what its last turn read. After a turn that answered in one thread of the
 * room, the next room turn of the same member on the same engine starts a new session instead.
 *
 * Each member has its own session in a room, and each engine instance keeps its own warm process, so the requirement is
 * kept for the member and the engine together: another member's turn, or the same member on another engine, neither
 * satisfies it nor loses it. It stays until a turn that carried the reset has been handed to its engine. */
export interface ThreadScopeTurn {
  /** True when this turn must start a new session because an earlier thread turn left its context in the old one. */
  reset: boolean;
  /** Call when the engine has accepted the turn. A turn that failed or was cancelled before that keeps the requirement. */
  handedOver(): void;
}

export function createThreadScopeResets() {
  const pending = new Map<string, Set<string>>();
  const ownerOf = (botId: string, instanceId: string) => JSON.stringify([botId, instanceId]);
  return {
    /** Call before a member's turn is sent. A thread turn leaves the requirement at once: the engine may have started
     * its new session even when the turn then fails. */
    begin(threadId: string, botId: string, instanceId: string, scoped: boolean): ThreadScopeTurn {
      const owner = ownerOf(botId, instanceId);
      if (scoped) {
        const owners = pending.get(threadId) ?? new Set<string>();
        owners.add(owner);
        pending.set(threadId, owners);
        return { reset: false, handedOver() {} };
      }
      return {
        reset: pending.get(threadId)?.has(owner) ?? false,
        handedOver() {
          const owners = pending.get(threadId);
          if (!owners?.delete(owner)) return;
          if (owners.size === 0) pending.delete(threadId);
        },
      };
    },
  };
}
