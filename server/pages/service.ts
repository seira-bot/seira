import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { EstateTargetStatus } from "../../shared/estate-target.ts";
import type { PublishedPageCard } from "../../shared/published-page.ts";
import type { ChatApps } from "../chat-apps.ts";
import { createPagesInternalRoutes, createPublishedPageRoutes } from "../routes/published-pages.ts";
import type { Store } from "../store.ts";
import { applyIncludedPagesMessage, pagesAccess, pagesNotOffered } from "./access.ts";
import { createPagesClient, SELF_HOSTED_MESSAGE, type PagesClient, type PagesConnection } from "./client.ts";
import type { EstateTargetChoice } from "./estate-target.ts";
import { createOwnEstates, type OwnEstatesAddress } from "./own-estates.ts";
import { createPagePublisher } from "./publisher.ts";
import { PublishedPagesStore, type PublishedPageRecord } from "./store.ts";

/** How often live published pages' folders are checked for changes. */
const LIVE_EVERY_MS = 15_000;

const waitingMessage = ({ server, link }: EstateTargetStatus) => (server || link
  ? "The place an admin chose for new Estates doesn't work right now, so nothing was published. An admin can choose again in Settings → Overview → Estates."
  : SELF_HOSTED_MESSAGE);

/** Seira links are not shared from Estates yet: the account's page that chooses who can open one is not offered.
 * While this is false, no Estate has a share link. */
export const SHARES_SEIRA_LINKS = false;
/** The page of the person's Seira account where they choose who can open a Seira link. */
export const ESTATE_SHARE_PATH = "/e/share";

/** Pages bots publish to a link: the bot tools' internal routes, the card's Unpublish, the desktop's sign-in message, and
 * the chat's page cards, which show a published page and its link. */
export function createPublishedPages(options: {
  dataDir: string;
  /** This server's Cloud home configuration, or null on a desktop or any other server. */
  cloudHome: { adminOrigin: string; machineId: string; bootstrapSecret: string } | null;
  /** True for `seira serve`: no desktop app hands over a Seira sign-in and there is no Cloud home. */
  selfHosted?: boolean;
  /** Where a self-hosted server serves its own Estates; null while that is off. */
  ownAddress?: OwnEstatesAddress | null;
  /** Where new Estates go; without it, on this server whenever it serves its own. */
  target?: EstateTargetChoice | null;
  /** A self-hosted server's Estates connection, which publishes at a Seira link; null while there is none to use. */
  connection?: PagesConnection | null;
  /** Whether an Estate at a Seira link gets the account's share page; absent, SHARES_SEIRA_LINKS. */
  sharing?: boolean;
  /** Other people sign in to this server: an Estate it serves itself is then never live. */
  shared?(): boolean;
  patch: (threadId: string, messageId: string, text: string, card: PublishedPageCard) => void;
  /** Live pages stop when their bot can no longer read the folder, and wait while the workspace is backed up or moved. */
  liveRoots?(botId: string, threadId: string): readonly string[] | null;
  paused?(): boolean;
  fetch?: typeof fetch;
  apps?: {
    chat: Pick<ChatApps, "publishablePage" | "showPublishedPage">;
    store: Pick<Store, "botByThread" | "groupByThread" | "messagesFor" | "patchMessage">;
  };
}) {
  const store = new PublishedPagesStore(join(options.dataDir, "published-pages.json"));
  const hosted = createPagesClient({ access: () => pagesAccess(options.cloudHome), notOffered: () => pagesNotOffered(options.cloudHome),
    selfHosted: options.selfHosted === true, connection: () => options.connection ?? null,
    ...(options.fetch ? { fetch: options.fetch } : {}) });
  const own = options.selfHosted ? createOwnEstates({ dir: join(options.dataDir, "estates"), address: options.ownAddress ?? null, ...(options.target ? { target: options.target } : {}), records: store }) : undefined;
  if (store.whole) own?.sweep();
  const client: PagesClient = { publish: async (input, call) => (own?.takes(input.pageId) ? own.client.publish(input, call)
    : !input.pageId && options.target?.waits() ? { ok: false, reason: "unavailable", message: waitingMessage(options.target.status()) } : hosted.publish(input, call)), unpublish: (pageId, call) => (own?.holds(pageId) ? own.client : hosted).unpublish(pageId, call) };
  const apps = options.apps;
  const pageRow = (threadId: string, messageId: string) => apps?.store.messagesFor(threadId).find((message) => message.id === messageId && message.kind === "app");
  // A page card keeps its own text, the page's: only the card's link changes.
  const patch = (threadId: string, messageId: string, text: string, card: PublishedPageCard) => {
    if (pageRow(threadId, messageId)) apps!.store.patchMessage(threadId, messageId, { publishedPage: card });
    else options.patch(threadId, messageId, text, card);
  };
  const publisher = createPagePublisher({ client, store, ...(own ? { own } : {}), shared: options.shared, patch, liveRoots: options.liveRoots, paused: options.paused });
  // Live pages whose folders changed are published again; each at most once a minute (the publisher's own limit).
  const liveTimer = setInterval(() => { void publisher.refreshLive(); }, LIVE_EVERY_MS);
  liveTimer.unref?.();
  const appPages = apps ? {
    botOf: (threadId: string) => (apps.store.groupByThread(threadId) ? null : apps.store.botByThread(threadId) ?? null),
    page: (threadId: string, messageId: string, rev?: number) => apps.chat.publishablePage(threadId, messageId, rev),
    published: (threadId: string, messageId: string) => {
      const card = pageRow(threadId, messageId)?.publishedPage;
      return card?.state === "live" && card.pageId ? card.pageId : null;
    },
    show: (threadId: string, messageId: string, publishedPage: PublishedPageCard) =>
      (pageRow(threadId, messageId) && apps.store.patchMessage(threadId, messageId, { publishedPage }) ? messageId : null),
  } : undefined;
  return {
    store, publisher, internal: createPagesInternalRoutes(publisher), routes: createPublishedPageRoutes(publisher, appPages), receive: applyIncludedPagesMessage,
    /** Whether the page opens at its link, as far as this server knows. */
    online: (record: PublishedPageRecord) => !record.audience || own?.serves(record) === true,
    /** Where the person chooses who can open a Seira link, on the service the server publishes through; null for an Estate
     * this server serves itself, or while there is no such page. */
    shareUrl: (record: PublishedPageRecord) => {
      if (record.audience || !(options.sharing ?? SHARES_SEIRA_LINKS)) return null;
      const through = pagesAccess(options.cloudHome)?.url ?? options.connection?.url;
      return through ? `${new URL(through).origin}${ESTATE_SHARE_PATH}?page=${encodeURIComponent(record.pageId)}` : null;
    },
    /** An Estate's own request; true when it was one. */
    serve: (req: IncomingMessage, res: ServerResponse, path: string) => own?.serve(req, res, path) === true,
    /** publish_page's card as the page itself, inline; null when it can't be shown so (the caller posts the link). */
    show: (args: Parameters<ChatApps["showPublishedPage"]>[0]) => apps?.chat.showPublishedPage(args) ?? null,
  };
}
