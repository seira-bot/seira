import type { IncomingMessage } from "node:http";
import { bodyThreadIds } from "../bot-visibility.ts";
import { onParsedBody } from "../harness/http.ts";
import { isTrashRoute } from "../thread-trash.ts";
import { NO_SUCH_CONVERSATION, SELECTED_THREAD_ROUTE } from "./team-private.ts";

/** A JSON body that names a trashed thread, or leaves it out on a route that then acts on a trashed selected thread, fails the read with 404. */
export function refuseTrashedBodyThreads(req: IncomingMessage, path: string, trashed: ReadonlySet<string>, selectedThread: (botId: string) => string | undefined): void {
  if (trashed.size === 0 || isTrashRoute(path)) return;
  const selectedRoute = SELECTED_THREAD_ROUTE.exec(path);
  onParsedBody(req, (body) => {
    if (bodyThreadIds(body).some((id) => trashed.has(id))) return { status: 404, error: NO_SUCH_CONVERSATION };
    const named = body && typeof body === "object" && !Array.isArray(body) && (body as { threadId?: unknown }).threadId !== undefined;
    const selected = selectedRoute && !named ? selectedThread(selectedRoute[1]!) : undefined;
    return selected && trashed.has(selected) ? { status: 404, error: NO_SUCH_CONVERSATION } : null;
  });
}
