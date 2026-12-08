import { join } from "node:path";

import type { WhiteboardFrame } from "../../shared/whiteboard.ts";
import { ATTACHMENTS_DIR, deleteAttachment } from "../attachments.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { threadsReferencing } from "../message-db.ts";
import { createWhiteboardRoutes } from "../routes/whiteboards.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { createWhiteboardHost } from "./whiteboard-host.ts";

export interface WhiteboardWiringDeps {
  dataDir: string;
  store: Pick<Store, "botByThread" | "groupByThread">;
  emit(frame: WhiteboardFrame): void;
  visible(auth: RequestAuth): VisibleSet;
  person(auth: RequestAuth): string;
  /** Removes a picture that no whiteboard holds any more, unless a message still uses it. */
  releasePicture?(name: string): void;
}

const releaseUnused = (name: string) => {
  if (threadsReferencing(name).length === 0) deleteAttachment(join(ATTACHMENTS_DIR, name));
};

/** The whiteboard host and its routes. `attachments()` names the pictures a Settings clear of the attachment store must keep. */
export function createWhiteboards(deps: WhiteboardWiringDeps) {
  const release = deps.releasePicture ?? releaseUnused;
  const host = createWhiteboardHost({ dataDir: deps.dataDir, emit: deps.emit, onPurged: (names) => names.forEach(release) });
  const threadBots = (threadId: string): readonly string[] => {
    const bot = deps.store.botByThread(threadId);
    return bot ? [bot.id] : deps.store.groupByThread(threadId)?.memberIds ?? [];
  };
  const routes = createWhiteboardRoutes({ host: () => host, visible: deps.visible, threadBots, person: deps.person });
  return { host, routes, attachments: () => host.store.attachments() };
}
