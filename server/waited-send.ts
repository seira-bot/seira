import { WAITED_ELSEWHERE } from "../shared/waited-send.ts";
import type { RequestAuth } from "./request-auth.ts";

/** Security invariant: a message that waited in a saved copy names the server and the session it was typed for
 * (`waitedFor`), and only those take it. Local workspaces share one address and a copied one has the same ids, so the
 * address and the ids alone don't say it. Null when the message did not wait, or waited for this one. */
export function waitedSendRefusal(waitedFor: unknown, environmentId: string, auth: RequestAuth): { error: string; code: typeof WAITED_ELSEWHERE } | null {
  if (waitedFor === undefined) return null;
  const { environmentId: server, sessionId } = Object(waitedFor) as { environmentId?: unknown; sessionId?: unknown };
  const session = auth.kind === "session" ? auth.session.id : null;
  return server === environmentId && sessionId === session ? null
    : { error: "this message was written for another server or sign-in", code: WAITED_ELSEWHERE };
}
