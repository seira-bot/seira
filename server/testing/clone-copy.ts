import type { CloneMove } from "../clone-move/clone-move.ts";
import type { CloneMessage } from "../clone-move/messages.ts";

/** Commits a synthetic clone as if the old server's data had arrived. */
export function commitWithData(move: CloneMove, operation: string, confirmation: CloneMessage): void {
  move.target.copying(operation, { restore: crypto.randomUUID(), freeze: confirmation.freeze! });
  move.target.commit(operation, confirmation, () => true);
}
