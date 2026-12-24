import { useEffect, useState } from "react";

import type { WhiteboardChanges } from "../../../shared/whiteboard";
import { api } from "@/state/api";

const NONE: ReadonlySet<string> = new Set();

/** The ids of the elements that a bot changed last, after change number `since`. Empty when there is nothing to look
 * back to, or when the server no longer knows that far back. */
export function useWhiteboardFresh(boardId: string, since: number | undefined, seq: number): ReadonlySet<string> {
  const [found, setFound] = useState<{ key: string; ids: ReadonlySet<string> }>({ key: "", ids: NONE });
  const key = `${boardId}:${since}`;
  useEffect(() => {
    if (since === undefined || seq <= since) return;
    let current = true;
    api<WhiteboardChanges>(`/api/whiteboards/${encodeURIComponent(boardId)}/changes?since=${since}`)
      .then((changes) => {
        if (!current) return;
        setFound({ key, ids: "resync" in changes ? NONE : new Set(changes.elements.filter((el) => el.by.kind === "bot").map((el) => el.id)) });
      })
      .catch(() => { if (current) setFound({ key, ids: NONE }); });
    return () => { current = false; };
  }, [boardId, since, seq, key]);
  return since !== undefined && seq > since && found.key === key ? found.ids : NONE;
}
