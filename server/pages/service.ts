import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { EstateAccess } from "../../shared/estate-access.ts";
import type { EstateTargetStatus } from "../../shared/estate-target.ts";
import type { PublishedPageCard } from "../../shared/published-page.ts";
import type { CopyAudience } from "../../shared/shared-copy.ts";
import type { ChatApps } from "../chat-apps.ts";
import { createPagesInternalRoutes, createPublishedPageRoutes } from "../routes/published-pages.ts";
import { createSharedCopyRoutes } from "../routes/shared-copies.ts";
import type { Store } from "../store.ts";
import { applyIncludedPagesMessage, pagesAccess, pagesNotOffered } from "./access.ts";
import { createChatCopies, type ChatOriginals } from "./chat-copies.ts";
import { createPagesClient, SELF_HOSTED_MESSAGE, type PagesClient, type PagesConnection } from "./client.ts";
import type { EstateTargetChoice } from "./estate-target.ts";
import { createOwnEstates, type OwnEstatesAddress } from "./own-estates.ts";
import { createPagePublisher } from "./publisher.ts";
import { PublishedPagesStore, type PublishedPageRecord } from "./store.ts";

/** How often live published pages' folders are checked for changes. */
const LIVE_EVERY_MS = 15_000;
/** How long the service's answer on who can open a Seira link is used before it is asked again. */
const ACCESS_FRESH_MS = 60_000;
/** Seira links whose access one listing asks for, newest first, and how long it waits for all of them. */
const ACCESS_ASKED = 50, ACCESS_WAIT_MS = 5_000, ACCESS_AT_ONCE = 4;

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
  /** The chats' documents and sheets, which can be shared as read-only copies; absent, none can. */
  originals?: ChatOriginals;
}) {
  const store = new PublishedPagesStore(join(options.dataDir, "published-pages.json"));
  const hosted = createPagesClient({ access: () => pagesAccess(options.cloudHome), notOffered: () => pagesNotOffered(options.cloudHome),
    selfHosted: options.selfHosted === true, connection: () => options.connection ?? null,
    ...(options.fetch ? { fetch: options.fetch } : {}) });
  const own = options.selfHosted ? createOwnEstates({ dir: join(options.dataDir, "estates"), address: options.ownAddress ?? null, ...(options.target ? { target: options.target } : {}), records: store }) : undefined;
  if (store.whole) own?.sweep();
  const client: PagesClient = { publish: async (input, call) => (own?.takes(input.pageId) ? own.client.publish(input, call)
    : !input.pageId && options.target?.waits() ? { ok: false, reason: "unavailable", message: waitingMessage(options.target.status()) } : hosted.publish(input, call)), unpublish: (pageId, call) => (own?.holds(pageId) ? own.client : hosted).unpublish(pageId, call),
    currentAccess: (pageId, signal) => (own?.holds(pageId) ? own.client : hosted).currentAccess(pageId, signal) };
  const apps = options.apps;
  const pageRow = (threadId: string, messageId: string) => apps?.store.messagesFor(threadId).find((message) => message.id === messageId && message.kind === "app");
  // A page card keeps its own text, the page's: only the card's link changes.
  const patch = (threadId: string, messageId: string, text: string, card: PublishedPageCard) => {
    if (pageRow(threadId, messageId)) apps!.store.patchMessage(threadId, messageId, { publishedPage: card });
    else options.patch(threadId, messageId, text, card);
  };
  const publisher = createPagePublisher({ client, store, ...(own ? { own } : {}), shared: options.shared, patch, liveRoots: options.liveRoots, paused: options.paused });
  // Live pages whose folders changed are published again; each at most once a minute (the publisher's own limit).
  const confirmed = new Map<string, { access: EstateAccess; at: number }>();
  // An answer asked for before the page's last publish says nothing about what that publish set, and one past a minute may
  // be out of date.
  const answer = (record: PublishedPageRecord, now: number) => {
    const known = confirmed.get(record.pageId);
    return known && known.at > record.updatedAt && known.at >= now - ACCESS_FRESH_MS ? known : null;
  };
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
  const sharing = options.sharing ?? SHARES_SEIRA_LINKS;
  /** Who can open each Seira link now, by page id. The owner can change it on the service, so the access the last publish
   * confirmed is asked for again. Security: a page the service did not answer for reads `unknown` when that publish said it
   * was narrower than a link, so a label never claims more privacy than the service has confirmed. */
  const currentAccess = async (records: readonly PublishedPageRecord[]): Promise<Map<string, EstateAccess | "unknown">> => {
    const out = new Map<string, EstateAccess | "unknown">();
    const now = Date.now();
    const links = records.filter((record) => !record.audience && !own?.holds(record.pageId));
    const asked = [...links].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ACCESS_ASKED)
      .filter((record) => !answer(record, now));
    const signal = AbortSignal.timeout(ACCESS_WAIT_MS);
    const ask = async (record: PublishedPageRecord) => {
      const sent = Date.now();
      const access = await client.currentAccess(record.pageId, signal).catch(() => null);
      if (access) confirmed.set(record.pageId, { access, at: sent });
      else confirmed.delete(record.pageId);
    };
    for (let i = 0; i < asked.length; i += ACCESS_AT_ONCE) await Promise.all(asked.slice(i, i + ACCESS_AT_ONCE).map(ask));
    for (const record of links) {
      const access = answer(record, now)?.access;
      out.set(record.pageId, access ?? (record.access ? "unknown" : "link"));
    }
    return out;
  };
  /** Whether the page opens at its link, as far as this server knows. */
  const online = (record: PublishedPageRecord) => !record.audience || own?.serves(record) === true;
  /** Where the person chooses who can open a Seira link, on the service the server publishes through; null for an Estate
   * this server serves itself, or while there is no such page. */
  const shareUrl = (record: PublishedPageRecord) => {
    if (record.audience || !sharing) return null;
    const through = pagesAccess(options.cloudHome)?.url ?? options.connection?.url;
    return through ? `${new URL(through).origin}${ESTATE_SHARE_PATH}?page=${encodeURIComponent(record.pageId)}` : null;
  };
  /** Who a new page can be for, the default first. One a self-hosted server makes over its connection is its owner's alone. */
  const choices = (): CopyAudience[] => {
    if (options.ownAddress && own?.takes(undefined)) return [options.ownAddress.audience];
    if (options.target?.waits()) return [];
    if (options.connection && !pagesAccess(options.cloudHome)) return ["invited"];
    return sharing ? ["link", "invited"] : ["link"];
  };
  const copies = options.originals && createChatCopies(options.originals, { publisher, record: (pageId) => store.get(pageId), choices, currentAccess, online, shareUrl });
  return {
    store, publisher, copies, internal: createPagesInternalRoutes(publisher, copies), receive: applyIncludedPagesMessage,
    routes: createPublishedPageRoutes(publisher, appPages), copyRoutes: copies ? [createSharedCopyRoutes(copies)] : [],
    currentAccess, online, shareUrl,
    /** An Estate's own request; true when it was one. */
    serve: (req: IncomingMessage, res: ServerResponse, path: string) => own?.serve(req, res, path) === true,
    /** publish_page's card as the page itself, inline; null when it can't be shown so (the caller posts the link). */
    show: (args: Parameters<ChatApps["showPublishedPage"]>[0]) => apps?.chat.showPublishedPage(args) ?? null,
  };
}
