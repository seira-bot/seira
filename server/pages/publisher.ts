import type { EstateAccess } from "../../shared/estate-access.ts";
import { PAGE_ID, type PublishedPageCard } from "../../shared/published-page.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { PageBundleError, pageSignature, pageSource, readPageBundle, skippedNote, stillReadable, type PageBundle } from "./bundle.ts";
import { liveFiles } from "./live.ts";
import type { PagesCall, PagesClient, PagesFailure, PageUsage } from "./client.ts";
import { AUDIENCE_WORDS, type OwnEstates } from "./own-estates.ts";
import type { PublishedPageRecord, PublishedPagesStore } from "./store.ts";

/** What a publish or unpublish comes to: the sentence for the bot (or the person's card), and whether it failed. */
export interface PageOutcome {
  status: number;
  text: string;
  card?: PublishedPageCard;
  reason?: PagesFailure["reason"];
  /** Refused because the page got its link, or was taken down, after this publish was asked for. */
  changed?: true;
}

export interface PublishInput {
  botId: string;
  threadId: string;
  path: string;
  title: string;
  /** An existing page to update; without it, a page this bot already published from the same file or folder is updated. */
  pageId?: string;
  /** The bot's own folders: nothing outside them is read. */
  roots: readonly string[];
  /** Puts a card in the conversation the tool was called from; its message id, or null when the conversation is gone. A live
   * card comes with the files published, so it can show the page itself. */
  post: (text: string, card: PublishedPageCard, bundle?: PageBundle) => string | null;
  /** The bot's tool call: nothing is sent to the pages service once its turn has ended or its request is gone. */
  call?: PagesCall;
  /** Publish it again by itself whenever its folder changes; kept as it was for a page published before when omitted. */
  live?: boolean;
}

const TITLE_MAX = 200;
const TITLE_REQUIRED: PageOutcome = { status: 400, text: "title is required: a short name for the page." };
const TAKEN_DOWN: PageOutcome = { status: 409, changed: true, text: "The page was taken down while this update waited, so nothing was published. Publish again only if the person wants a new link." };
const pageTitle = (raw: string) => redactSecretsInText(raw.trim()).slice(0, TITLE_MAX);
/** What an opaque origin cannot load, even from its own folder. */
const NEEDS_ORIGIN = /\.(?:json|csv|tsv|ndjson|geojson|topojson|parquet|arrow|mjs|woff2?|ttf|otf)$/i;
const usageWords = (usage: PageUsage) => `${usage.pages} of ${usage.limit} pages`;

/** The message text every client shows, the card's own words for one that doesn't draw it. */
export function cardText(card: PublishedPageCard): string {
  if (card.state === "limit") return card.message ?? "This account's pages are used up.";
  if (card.state === "unpublished") return `Unpublished “${card.title}”. Its link no longer opens.`;
  if (card.uncertain) return `“${card.title}” may be live: ${card.url}. Unpublish it to remove it.`;
  return `Published “${card.title}”: ${card.url}${card.usage ? ` (${usageWords(card.usage)})` : ""}`;
}

/** A publish, with the folder's fingerprint when a live republish took it before reading the files. */
type LivePublish = Pick<PublishInput, "botId" | "threadId" | "title" | "pageId" | "post" | "call" | "live"> & {
  signature?: string | null; refresh?: true;
  /** The document or sheet the page is a read-only copy of. */
  copyOf?: PublishedPageRecord["copyOf"];
  /** Who can open a new page, when it is fewer than anyone with the link. */
  access?: Exclude<EstateAccess, "link">;
  /** Something in the copy looked like a secret and was hidden; `cut`: so was all that follows a private key; `check`:
   * nothing was, though the copy mentions a password. */
  masked?: boolean; cut?: boolean; check?: boolean;
};

/** A live page is published again at most this often, however often its folder changes. */
const LIVE_MIN_MS = 60_000;
/** A live page whose folder can't be published as it is (no index.html, over a limit) waits this long before another try. */
const LIVE_BROKEN_MS = 10 * 60_000;

const failureStatus: Record<PagesFailure["reason"], number> = { sign_in: 403, limit: 402, rate_limited: 429, gone: 410, refused: 400, unavailable: 503, elsewhere: 409 };

export function createPagePublisher(deps: {
  client: PagesClient;
  store: PublishedPagesStore;
  /** The pages this server serves itself; absent where it never does. */
  own?: Pick<OwnEstates, "on" | "takes" | "serves">;
  /** Security: other people sign in to this server. Their turns write in the folders of the conversations they join, so a
   * page it serves itself is then never live: only a turn or a person who may publish changes what its link shows. */
  shared?(): boolean;
  /** Re-draws a card already in a conversation (an unpublished page's). */
  patch: (threadId: string, messageId: string, text: string, card: PublishedPageCard) => void;
  /** The folders the bot may read in the conversation of the page's latest card; null once the bot is gone. */
  liveRoots?(botId: string, threadId: string): readonly string[] | null;
  /** True while the workspace is being backed up, restored or moved: live pages wait. */
  paused?(): boolean;
}) {
  const { client, store } = deps;

  // One publish at a time per bot and source, so two at once can't both find no page and each create one; an update also
  // queues on its page. An unpublish waits for both, so an update's late answer can't bring back its record. Always the
  // source's queue before the page's.
  const queues = new Map<string, Promise<unknown>>();
  const pageKey = (pageId: string) => `page:${pageId}`;
  // A document or sheet has one copy, whichever bot of a room publishes it.
  const sourceKey = (of: Pick<LivePublish, "botId" | "copyOf">, source: string) => (of.copyOf ? source : JSON.stringify([of.botId, source]));
  const serially = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.then(work, work);
    const settled = run.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
    return run;
  };

  /** The page this file or folder was published to. A workspace that moved to its own server may know two: the one it
   * serves itself, which is the one to change, and one at a Seira link, which it can't reach. */
  const fromSource = (botId: string, source: string): PublishedPageRecord | null =>
    (deps.own && store.list().find((record) => record.audience && record.botId === botId && record.source === source)) || store.fromSource(botId, source);
  /** At a Seira link, while this server publishes its own: listed, and never updated from here. */
  const outOfReach = (record: PublishedPageRecord | null) => (deps.own?.on && record && !record.audience ? record : null);
  const copyFrom = (source: string): PublishedPageRecord | null => {
    const copies = store.list().filter((record) => record.copyOf && record.source === source);
    return copies.find((record) => record.audience) ?? copies[0] ?? null;
  };
  /** The page a publish updates, and the one out of reach that it can't. */
  const targetOf = (input: Pick<LivePublish, "botId" | "pageId" | "copyOf">, source: string): { target?: string; left: PublishedPageRecord | null } => {
    const named = input.pageId ? store.get(input.pageId) : null;
    if (input.pageId && !outOfReach(named)) return { target: input.pageId, left: null };
    const known = input.copyOf ? copyFrom(source) : fromSource(input.botId, source), left = outOfReach(known);
    return { ...(known && !left ? { target: known.pageId } : {}), left: outOfReach(named) ?? left };
  };

  const markUnpublished = (pageId: string, usage: PageUsage | null): PublishedPageCard | null => {
    const record = store.forget(pageId);
    if (!record) return null;
    const card: PublishedPageCard = { state: "unpublished", title: record.title, pageId, url: record.url, ...(usage ? { usage } : {}) };
    for (const shown of record.cards) {
      try { deps.patch(shown.threadId, shown.messageId, cardText(card), card); } catch { /* A conversation deleted since keeps nothing to re-draw. */ }
    }
    return card;
  };

  const pages = {
    async publish(input: PublishInput): Promise<PageOutcome> {
      if (!pageTitle(input.title)) return TITLE_REQUIRED;
      if (input.pageId !== undefined && !PAGE_ID.test(input.pageId)) return { status: 400, text: "page_id must be the id of a page you published, from its link." };
      let bundle, target: string | undefined, signature: string | null = null;
      try {
        // A live page's fingerprint is taken before its files are read, so a change made during the read is published next.
        const source = await pageSource(input.path, input.roots);
        ({ target } = targetOf(input, source));
        const remembered = target ? store.get(target) : null;
        if (input.live ?? remembered?.live === true) signature = await pageSignature(source);
        bundle = await readPageBundle(input.path, input.roots);
      } catch (error) {
        if (error instanceof PageBundleError) return { status: error.status, text: error.message };
        throw error;
      }
      return publishBundle({ ...input, signature }, bundle, target);
    },

    /** A page built here rather than read from a folder (a chat page the person publishes from the preview, a copy of a
     * document or sheet); `source` keeps its link across publishes. */
    async publishFiles(input: Omit<LivePublish, "live" | "signature" | "refresh"> & { source: string; files: PageBundle["files"] }): Promise<PageOutcome> {
      return publishBundle(input, { source: input.source, files: input.files, bytes: input.files.reduce((sum, file) => sum + file.data.byteLength, 0), skipped: [] });
    },

    /** The page a copy with this source is at, and one at a Seira link that this server can't reach. */
    copyAt(source: string): { page: PublishedPageRecord | null; left: PublishedPageRecord | null } {
      const known = copyFrom(source), left = outOfReach(known);
      return { page: left ? null : known, left };
    },
  };

  // A live republish names its page, so it takes only the page's queue. `asked`: the page there was to update when the
  // publish was asked for.
  function publishBundle(input: LivePublish, bundle: PageBundle, asked = targetOf(input, bundle.source).target): Promise<PageOutcome> {
    // A page out of reach is not the one to update, so the publish goes on as if no page was named.
    const named = targetOf(input, bundle.source).target === input.pageId ? input.pageId : undefined;
    const onPage = async () => {
      const { target, left } = targetOf(input, bundle.source), wanted = { ...input, pageId: named };
      // Security: nothing says any more who could open a page that was taken down meanwhile, so no new page takes its place.
      if (asked && !target) return TAKEN_DOWN;
      return target ? serially(pageKey(target), () => publishNow(wanted, bundle, left, target)) : publishNow(wanted, bundle, left);
    };
    return named ? onPage() : serially(sourceKey(input, bundle.source), onPage);
  }

  async function publishNow(input: LivePublish, bundle: PageBundle, left: PublishedPageRecord | null, target?: string): Promise<PageOutcome> {
    const title = pageTitle(input.title);
    if (!title) return TITLE_REQUIRED;
    // A republish that waited its turn behind an unpublish, or a publish that turned live off, is no longer wanted. One of a
    // page out of reach has no page left to name here, so it makes no Estate by itself.
    if (input.refresh && !(input.pageId && store.get(input.pageId)?.live)) return { status: 409, text: "The page is no longer live." };
    const remembered = target ? store.get(target) : null;
    // Security: as above, for a page taken down while this publish waited for the page itself.
    if (target && !remembered && !input.pageId) return TAKEN_DOWN;
    if (remembered?.copyOf && remembered.source !== bundle.source) return { status: 409, text: `That link shows a copy of a ${remembered.copyOf.kind}. To update it, pass the ${remembered.copyOf.kind}'s id as path.` };
    // Security: an access asked for a new page says nothing about one that got its link meanwhile.
    if (remembered && input.access) return { status: 409, changed: true, text: "It has a link already. Check who can open that link, then publish again." };
    // Security: a page published for the tailnet never opens at a new address by itself, only when a person asks again.
    if (input.refresh && remembered?.audience && !deps.own?.serves(remembered)) return { status: 409, text: "This server no longer serves the page at its link." };
    const wanted = input.live ?? remembered?.live === true;
    const planFor = (page: string | undefined) => {
      const here = deps.own?.takes(page) === true, held = wanted && here && deps.shared?.() === true, live = wanted && !held;
      return { held, live, signature: live ? input.signature ?? null : null, files: live && !here ? liveFiles(bundle.files) : bundle.files };
    };
    let { held, live, signature, files } = planFor(target);
    if (input.refresh && held) return { status: 409, text: "A page this server serves is not live while other people sign in to it." };
    // A page that may be public is recorded before its upload, so it can always be taken down. Its old fingerprint
    // stays, so a live page whose upload is uncertain is published again.
    const uncertainRecord = (page: Parameters<Parameters<PagesClient["publish"]>[0]["beforeUpload"]>[0], card: { threadId: string; messageId: string } | null) => store.published({
      ...page, title, botId: remembered?.botId ?? input.botId, source: bundle.source, card, uncertain: true, live, signature: remembered?.signature ?? null,
      ...(input.copyOf ? { copyOf: input.copyOf } : {}), access: remembered?.access ?? input.access });
    let pending: string | undefined;
    const beforeUpload = (page: Parameters<typeof uncertainRecord>[0]) => {
      if (store.get(page.pageId)) return;
      uncertainRecord(page, null);
      pending = page.pageId;
    };
    let result = await client.publish({ title, files, ...(target ? { pageId: target } : {}), ...(input.access ? { access: input.access } : {}), beforeUpload }, input.call);
    // The page this folder was published to before is gone (unpublished, or taken down): it gets a new link.
    if (!result.ok && result.reason === "gone" && !input.pageId && target) {
      // A new page can go to another place than the one that is gone.
      ({ held, live, signature, files } = planFor(undefined));
      // Security: the new page opens for no more people than the one that is gone, whose record keeps that until there is one.
      result = await client.publish({ title, files, ...(remembered?.access ? { access: remembered.access } : {}), replaces: target, beforeUpload }, input.call);
      if (result.ok || result.uncertain) store.forget(target);
    }
    if (!result.ok) {
      if (result.uncertain) {
        const card: PublishedPageCard = { state: "live", title, ...result.uncertain, uncertain: true };
        const messageId = input.post(cardText(card), card);
        uncertainRecord(result.uncertain, messageId ? { threadId: input.threadId, messageId } : null);
        return { status: failureStatus[result.reason], text: cardText(card), card, reason: result.reason };
      }
      if (pending) store.forget(pending);
      if (result.reason === "limit") {
        const card: PublishedPageCard = { state: "limit", title, message: result.message, ...(result.usage ? { usage: result.usage } : {}), ...(result.upgrade ? { upgrade: true } : {}),
          ...(result.plan ? { plan: result.plan } : {}) };
        input.post(cardText(card), card);
        return { status: 402, text: `${result.message} Tell the person this in your reply.`, card, reason: result.reason };
      }
      return { status: failureStatus[result.reason], text: result.message, reason: result.reason };
    }
    const card: PublishedPageCard = { state: "live", title, pageId: result.pageId, url: result.url, ...(result.audience ? {} : { usage: result.usage }) };
    const messageId = input.post(`${cardText(card)}${result.audience ? `. ${AUDIENCE_WORDS[result.audience]} can open it.` : ""}`, card, input.copyOf ? undefined : bundle);
    store.published({ pageId: result.pageId, url: result.url, title, botId: remembered?.botId ?? input.botId, source: bundle.source,
      card: messageId ? { threadId: input.threadId, messageId } : null, live, signature, audience: result.audience, access: result.access, ...(input.copyOf ? { copyOf: input.copyOf } : {}) });
    const updated = Boolean(target) && result.pageId === target;
    const lines = [
      updated ? `Updated “${title}” at the same link: ${result.url}` : `Published “${title}” at ${result.url}`,
      result.audience ? `Page id ${result.pageId}. This server serves the page itself. ${AUDIENCE_WORDS[result.audience]} can open it; say so in your reply.`
        : `Page id ${result.pageId}. This account now has ${usageWords(result.usage)}.`,
      input.copyOf ? `A card with the link, Copy link and Unpublish is in the chat. The page is a read-only copy of the ${input.copyOf.kind} as it is now, without its ${input.copyOf.kind === "sheet" ? "formulas" : "pictures"}: later changes show there only after you publish the ${input.copyOf.kind} again, which updates this same link.`
        : "A card with the link, Copy link and Unpublish is in the chat. Publishing the same file or folder again updates this same link.",
      ...(input.copyOf && !result.audience && result.access !== "invited" ? [`${result.access === "team" ? "Only the team" : "Anyone with the link"} can open it; say so in your reply.`] : []),
      ...(input.masked ? [`Text that looked like a password or key is hidden in the copy.${input.cut ? " A private key in it has no last line, so all text after that key is hidden too." : ""} Tell the person.`] : []),
      ...(input.masked || input.check ? ["Not every password can be found. Ask the person to check the copy before they send the link."] : []),
      ...(live ? [`It is live: when a file in its folder changes, it is published again by itself (at most once a minute)${result.audience ? "; open copies show it after a reload" : " and open copies reload"}.`] : []),
      ...(held ? ["It is not live, and does not update by itself: other people sign in to this server and can change files here, so its link changes only when someone who may publish asks. After a change, publish it again. Tell the person."] : []),
      ...(left ? [`An earlier page from before this server, ${left.url}, is not updated and may still open. This server can't change it or take it down; that is done where it was published. It stays on the Estates page.`] : []),
      ...(result.audience && files.some((file) => NEEDS_ORIGIN.test(file.path)) ? ["On this server a page can't fetch its own data files, or load its own fonts or JavaScript modules. Put data in the HTML or in a plain script file, then publish again."] : []),
      ...(!result.audience && "access" in result && result.access === "invited" ? ["Only the owner of the Seira account can open it for now, after signing in; they can share it from the Estates page. Say so in your reply."] : []),
      ...(result.badge ? ["Free pages carry a small “Made with Seira” badge."] : []),
      skippedNote(bundle.skipped),
    ];
    return { status: 200, text: lines.filter(Boolean).join("\n"), card };
  }

  async function unpublishNow(pageId: string, call: PagesCall | undefined): Promise<PageOutcome> {
    const title = store.get(pageId)?.title;
    const result = await client.unpublish(pageId, call);
    if (!result.ok && result.reason !== "gone") return { status: failureStatus[result.reason], text: result.message, reason: result.reason };
    const card = markUnpublished(pageId, result.ok ? result.usage : null)
      ?? { state: "unpublished" as const, title: title ?? pageId, pageId, ...(result.ok && result.usage ? { usage: result.usage } : {}) };
    return { status: 200, text: result.ok ? `Unpublished${title ? ` “${title}”` : ""}. Its link no longer opens.` : "That page was already taken down.", card };
  }

  // When each live page may next be tried: one that fails to publish waits as long as one that changed, and one whose
  // folder can't be published as it is waits longer.
  const nextTry = new Map<string, number>();
  let refreshing = false;

  return {
    ...pages,

    /** Publishes each live page whose folder changed again, to the same link; how many were published. */
    async refreshLive(now = Date.now()): Promise<number> {
      if (refreshing || deps.paused?.()) return 0;
      refreshing = true;
      let changed = 0;
      try {
        // For good, not only while they are shared: what a person wrote meanwhile must not go out once they leave.
        if (deps.shared?.()) for (const record of store.list().filter((each) => each.live && each.audience)) store.published({ ...record, card: null, live: false }, record.updatedAt);
        for (const record of store.list().filter((each) => each.live)) {
          if (now < Math.max(record.updatedAt + LIVE_MIN_MS, nextTry.get(record.pageId) ?? 0)) continue;
          // The bot is gone or no longer has the folder: the page stays at its link as it is, and stops being republished.
          const threadId = record.cards.at(-1)?.threadId;
          if (deps.liveRoots && !(await stillReadable(record.source, threadId ? deps.liveRoots(record.botId, threadId) : null))) {
            store.published({ ...record, card: null, live: false }, record.updatedAt);
            continue;
          }
          const signature = await pageSignature(record.source);
          if (signature === null || signature === record.signature) continue;
          nextTry.set(record.pageId, now + LIVE_MIN_MS);
          let bundle;
          try {
            bundle = await readPageBundle(record.source, [record.source], undefined, { exactRoots: true });
          } catch (error) {
            if (!(error instanceof PageBundleError)) throw error;
            nextTry.set(record.pageId, now + LIVE_BROKEN_MS);
            continue;
          }
          if (bundle.source !== record.source) continue;
          // A backup or move began while the folder was read: nothing is sent; the folder is read again after it.
          if (deps.paused?.()) { nextTry.delete(record.pageId); break; }
          const outcome = await publishBundle({ botId: record.botId, threadId: "", title: record.title, pageId: record.pageId, post: () => null, live: true, signature, refresh: true }, bundle);
          if (outcome.status === 200) changed++;
          // Taken down elsewhere: its cards say so, and it stops being published.
          else if (outcome.status === 410) markUnpublished(record.pageId, null);
        }
      } catch (error) {
        console.error("pages: live page refresh failed", error);
      } finally {
        refreshing = false;
      }
      return changed;
    },

    /** Takes a page down, by its id or the file or folder it came from (with the bot's folders). */
    async unpublish(input: { pageId?: string; path?: string; botId?: string; roots?: readonly string[]; call?: PagesCall }): Promise<PageOutcome> {
      const pageId = input.pageId;
      if (pageId !== undefined && !PAGE_ID.test(pageId)) return { status: 400, text: "page_id must be the id of a page you published, from its link." };
      const takeDown = (id: string) => serially(pageKey(id), () => unpublishNow(id, input.call));
      if (!pageId && input.path && input.botId && input.roots) {
        const botId = input.botId;
        const notFound: PageOutcome = { status: 404, text: `No page was published from ${input.path}. Pass the page_id from its link instead.` };
        let source: string;
        try {
          source = await pageSource(input.path, input.roots);
        } catch (error) {
          if (!(error instanceof PageBundleError)) throw error;
          return notFound;
        }
        return serially(sourceKey({ botId }, source), async () => {
          const record = fromSource(botId, source);
          return record ? takeDown(record.pageId) : notFound;
        });
      }
      if (!pageId) return { status: 400, text: "Pass the page_id of the page to unpublish, or the path it was published from." };
      const record = store.get(pageId);
      return record ? serially(sourceKey(record, record.source), () => takeDown(pageId)) : takeDown(pageId);
    },
  };
}
export type PagePublisher = ReturnType<typeof createPagePublisher>;
