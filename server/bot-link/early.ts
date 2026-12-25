// Results that came before their hand-off was registered again. After a restart, the hand-offs a server had sent wait
// in the coordinator's queue for a moment, while the other place already sends the results it kept. Such a result is
// kept here, not acknowledged, until its hand-off runs again and takes it. The other place keeps its copy, with the
// files, until it hears `done`, so a second restart loses nothing.
//
// Security: a peer can only leave a result for unfinished work that went to one of its own bots, one for each hand-off.
import type { HandoffView } from "../coordinator.ts";
import { parseLinked, type ResultFrame } from "./protocol.ts";

const ENDED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** `settled`: the hand-off has its result, although its node has not ended yet. */
export function createEarly(node: (id: string) => HandoffView | undefined, settled: (id: string) => boolean) {
  const kept = new Map<string, { peer: string; frame: ResultFrame }>();
  /** A hand-off to `peer` that has no result yet and will run again. */
  const waits = (peer: string, id: string): boolean => {
    const one = settled(id) ? undefined : node(id);
    return Boolean(one?.parentId) && !ENDED.has(one!.status) && parseLinked(one!.botId)?.peer === peer;
  };
  return {
    waits,
    /** Keeps the result when its hand-off waits to run again. False: nothing waits for it. */
    hold(peer: string, frame: ResultFrame): boolean {
      for (const [id, one] of kept) if (!waits(one.peer, id)) kept.delete(id);
      if (!waits(peer, frame.id)) return false;
      kept.set(frame.id, { peer, frame });
      return true;
    },
    take(peer: string, id: string): ResultFrame | undefined {
      const one = kept.get(id);
      kept.delete(id);
      return one?.peer === peer ? one.frame : undefined;
    },
    /** The link to this place (to every place when null) ended, or it sends its results again in a new session: the files
     * of an old copy may be gone by then. */
    drop(peer: string | null): void { for (const [id, one] of kept) if (peer === null || one.peer === peer) kept.delete(id); },
  };
}
