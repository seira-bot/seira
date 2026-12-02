/** A process kept warm for a room thread still holds what its last turn read. After a turn that answered in one
 * thread of the room, the next turn on that room thread starts a new session instead. */
export function createThreadScopeResets() {
  const pending = new Set<string>();
  return {
    /** True when this turn must start a new session because the turn before it was a thread turn. */
    take(threadId: string, scoped: boolean): boolean {
      if (scoped) {
        pending.add(threadId);
        return false;
      }
      return pending.delete(threadId);
    },
  };
}
