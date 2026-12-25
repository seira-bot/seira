// The signed-in sites of a browser on Seira's own Chrome driver: listed, signed out of and added to over the driver's
// connection. A closed browser starts for it on a blank tab and closes after.
import {
  cdpCookie, hostOfCookie, hostOfOrigin, inSite, isCookie, ORIGIN_STORAGE, originOf, originsOf, signedInSites,
  type ImportCookie, type SavedOrigin, type SignedInSites,
} from "../browser-sites.ts";
import type { CdpBrowser } from "./cdp/browser.ts";
import { isGone } from "./cdp/errors.ts";
import type { CdpPage } from "./cdp/page.ts";
import { ChromeImportError } from "./chrome-import/errors.ts";
import type { BrowserVisit } from "./service.ts";

/** A browser whose sign-ins this driver keeps, not agent-browser's saved state. */
export interface ChromeSitesTarget {
  session: string;
  /** False while neither this browser nor the one its profile is copied from ever ran, so it has no sign-in. */
  used(): boolean;
  /** What the last visit found, while the browser is closed and has not run since. */
  remembered(): Promise<SignedInSites | null>;
  visit<T>(act: (visit: BrowserVisit) => Promise<T>): Promise<T>;
}

const PAGE_MS = 5_000;
const NONE: SignedInSites = { running: false, sites: [] };

// Security: Chrome's own words may repeat what it was sent, and these errors reach the page and the log.
const UNREAD = "The browser did not answer. Try again.";
const UNFINISHED = "The browser did not finish signing out. Look at the list, then try again.";
const UNWRITTEN = "The browser did not take these sign-ins. Try again.";

async function inOwnWords<T>(words: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch { throw new ChromeImportError(503, words); }
}

async function cookiesOf(browser: CdpBrowser): Promise<unknown[]> {
  const { cookies } = await browser.connection.root.send<{ cookies?: unknown[] }>("Storage.getCookies");
  return cookies ?? [];
}

function valueIn<T>(page: CdpPage, frameId: string, expression: string): Promise<T> {
  return page.frames.inWorld(frameId, async (session, contextId) => {
    const { result } = await session.send<{ result: { value: T } }>("Runtime.evaluate", { expression, contextId, returnByValue: true }, { timeoutMs: PAGE_MS });
    return result.value;
  });
}

/** What the pages open now keep; Chrome names no other site that keeps only storage. A page that does not answer is left out. */
async function openOrigins(browser: CdpBrowser): Promise<SavedOrigin[]> {
  const found = await Promise.all(browser.pages().map(async (page) => {
    const origin = originOf(page.url());
    if (!origin) return [];
    const entries = await valueIn<number>(page, page.frames.mainFrameId, "localStorage.length + sessionStorage.length").catch(() => 0);
    return entries > 0 ? [{ origin, localStorage: [entries] }] : [];
  }));
  return found.flat();
}

async function read({ browser, running, remember }: BrowserVisit): Promise<SignedInSites> {
  const found = { running, sites: signedInSites(await cookiesOf(browser), await openOrigins(browser)) };
  remember(found);
  return found;
}

/** Chrome writes its history file some seconds late, so each tab's own history counts too. */
async function shownIn(page: CdpPage): Promise<string[]> {
  const { entries } = await page.session.send<{ entries?: Array<{ url?: string }> }>("Page.getNavigationHistory", {}, { timeoutMs: PAGE_MS });
  return [...(entries ?? []).map((entry) => entry.url ?? ""), ...page.frames.all().map((frame) => frame.url)];
}

const unlessGone = (error: unknown) => { if (!isGone(error)) throw error; };

async function clearOpenPages(page: CdpPage, matches: (host: string | null) => boolean): Promise<void> {
  for (const frame of page.frames.all()) {
    const origin = originOf(frame.url);
    if (origin && matches(hostOfOrigin(origin))) await valueIn(page, frame.id, "try { sessionStorage.clear() } catch {}").catch(unlessGone);
  }
}

async function clear({ browser, visited, forget }: BrowserVisit, site: string | null): Promise<void> {
  const page = browser.pages()[0];
  if (!page) throw new Error("No page is open.");
  const all = (await cookiesOf(browser)).filter(isCookie);
  const shown = await Promise.all(browser.pages().map((open) => shownIn(open).catch(() => [])));
  const seen = [...visited(), ...shown.flat()].flatMap((url) => originOf(url) ?? []);
  // Security: "com" is no site, and would take every .com site with it. A name without a dot has to be a host seen here.
  if (site !== null && !site.includes(".") && ![...all.map(hostOfCookie), ...seen.map(hostOfOrigin)].includes(site)) return;
  forget(site === null);
  const matches = (host: string | null) => host !== null && (site === null || inSite(host, site));
  const cookies = all.filter((cookie) => matches(hostOfCookie(cookie)));
  const origins = new Set([
    ...[...(site === null ? [] : [site]), ...cookies.map(hostOfCookie)].flatMap(originsOf),
    ...seen.filter((origin) => matches(hostOfOrigin(origin))),
  ]);
  if (site === null) await browser.connection.root.send("Storage.clearCookies");
  else for (const { name, domain, path, partitionKey } of cookies) {
    await page.session.send("Network.deleteCookies", { name, domain, path, ...(partitionKey ? { partitionKey } : {}) });
  }
  for (const origin of origins) await page.session.send("Storage.clearDataForOrigin", { origin, storageTypes: ORIGIN_STORAGE });
  for (const open of browser.pages()) await clearOpenPages(open, matches);
}

export async function listChromeSites(target: ChromeSitesTarget): Promise<SignedInSites> {
  if (!target.used()) return NONE;
  return await target.remembered() ?? target.visit((visit) => inOwnWords(UNREAD, () => read(visit)));
}

/** Every site without `site`. One that keeps only storage leaves the list with its tab, so a `site` that is not on it is
 * cleared all the same. A closed browser forgets its tabs too: each keeps its own copy of what a site stored. */
export function signOutOfChromeSites(target: ChromeSitesTarget, site: string | null): Promise<SignedInSites> {
  if (!target.used()) return Promise.resolve(NONE);
  return target.visit((visit) => inOwnWords(UNFINISHED, async () => {
    await clear(visit, site);
    return read(visit);
  }));
}

/** Same name, domain and path replace. Security: `beforeWrite` runs in the same tick as the write, after every wait. A
 * throw of it passes through, and nothing is written. */
export function importIntoChromeSites(target: ChromeSitesTarget, cookies: readonly ImportCookie[], beforeWrite?: () => void): Promise<SignedInSites> {
  if (cookies.length === 0) return listChromeSites(target);
  return target.visit(async (visit) => {
    beforeWrite?.();
    return inOwnWords(UNWRITTEN, async () => {
      await visit.browser.connection.root.send("Storage.setCookies", { cookies: cookies.map(cdpCookie) });
      return read(visit);
    });
  });
}
