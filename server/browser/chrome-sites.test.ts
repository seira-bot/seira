import { describe, expect, it, vi } from "vitest";

import { importIntoChromeSites, listChromeSites, signOutOfChromeSites, type ChromeSitesTarget } from "./chrome-sites.ts";
import type { SignedInSites } from "../browser-sites.ts";
import type { CdpBrowser } from "./cdp/browser.ts";

const SECRET = "made-up-sign-in-value";
type Sent = { method: string; params: Record<string, unknown> };

function chrome(fails: string | null = null, used = true, remembered: SignedInSites | null = null, history = ["https://old.shop.example/x", "https://news.example/"], more?: { name: string; domain: string }) {
  let jar = [
    { name: "a", value: SECRET, domain: ".shop.example", path: "/" },
    { name: "b", value: SECRET, domain: "app.shop.example", path: "/" },
    { name: "c", value: SECRET, domain: "myshop.example", path: "/" },
    { name: "d", value: SECRET, domain: "old.shop.example", path: "/", partitionKey: { topLevelSite: "https://news.example", hasCrossSiteAncestor: true } },
    ...(more ? [{ ...more, value: SECRET, path: "/" }] : []),
  ].map((cookie) => ({ ...cookie, expires: Date.now() / 1000 + 86_400, httpOnly: true, secure: true, session: false }));
  const root: Sent[] = [];
  const page: Sent[] = [];
  const send = (sent: Sent[]) => async (method: string, params: Record<string, unknown> = {}) => {
    sent.push({ method, params });
    if (method === fails) throw new Error(`Invalid parameters ${SECRET}`);
    if (method === "Storage.clearCookies") jar = [];
    if (method === "Network.deleteCookies") jar = jar.filter((cookie) => cookie.name !== params.name || cookie.domain !== params.domain);
    return method === "Storage.getCookies" ? { cookies: jar } : {};
  };
  const cleared: string[] = [];
  const world = (id: string) => ({ send: async () => { cleared.push(id); return { result: { value: 0 } }; } });
  const frames = [{ id: "shop", url: "https://shop.example/cart" }, { id: "news", url: "https://news.example/" }];
  const tab = {
    url: () => "about:blank", session: { send: send(page) },
    frames: { mainFrameId: "main", all: () => frames, inWorld: (id: string, act: (session: unknown, context: number) => unknown) => act(world(id), 1) },
  };
  const browser = { connection: { root: { send: send(root) } }, pages: () => [tab] } as unknown as CdpBrowser;
  const forget = vi.fn();
  const remember = vi.fn();
  const visit = vi.fn((act: Parameters<ChromeSitesTarget["visit"]>[0]) =>
    act({ browser, running: false, visited: () => history, forget, remember }));
  const target = { session: "bot-a", used: () => used, remembered: async () => remembered, visit } as unknown as ChromeSitesTarget;
  const origins = () => page.filter((sent) => sent.method === "Storage.clearDataForOrigin").map((sent) => String(sent.params.origin));
  return { target, root, page, cleared, forget, remember, visit, origins };
}
const names = (answer: { sites: Array<{ site: string }> }) => answer.sites.map((entry) => entry.site);

describe("the signed-in sites of the new browser", () => {
  it("signs out of one site with its subdomains and its visited pages, and of no site whose name only ends like it", async () => {
    const { target, root, page, cleared, forget, remember, origins } = chrome();
    expect(names(await signOutOfChromeSites(target, "shop.example"))).toEqual(["myshop.example"]);
    expect(page.filter((sent) => sent.method === "Network.deleteCookies").map((sent) => sent.params.name)).toEqual(["a", "b", "d"]);
    expect(page.filter((sent) => sent.params.name === "d").map((sent) => sent.params.partitionKey)).toEqual([{ topLevelSite: "https://news.example", hasCrossSiteAncestor: true }]);
    expect(cleared).toEqual(["shop"]);
    expect(root.map((sent) => sent.method)).not.toContain("Storage.clearCookies");
    expect(origins()).toEqual(expect.arrayContaining(["https://shop.example", "http://shop.example", "https://app.shop.example", "https://old.shop.example"]));
    expect(origins().filter((origin) => /myshop|news/.test(origin))).toEqual([]);
    expect(forget.mock.calls).toEqual([[false]]);
    expect(remember.mock.lastCall?.[0]).toMatchObject({ sites: [{ site: "myshop.example" }] });
  });

  it("signs out of every site, with the visited ones that keep no cookie", async () => {
    const { target, forget, origins } = chrome();
    expect(await signOutOfChromeSites(target, null)).toEqual({ running: false, sites: [] });
    expect(origins()).toContain("https://news.example");
    expect(forget.mock.calls).toEqual([[true]]);
  });

  it("clears a visited site that the list does not name, and leaves the listed ones", async () => {
    const { target, page, origins } = chrome();
    expect(names(await signOutOfChromeSites(target, "news.example"))).toHaveLength(2);
    expect(page.filter((sent) => sent.method === "Network.deleteCookies")).toEqual([]);
    expect(origins()).toEqual(["https://news.example", "http://news.example"]);
  });

  it("takes a name without a dot only as a host that was seen, so no whole top-level domain goes", async () => {
    const { target, page, forget, origins } = chrome();
    expect(names(await signOutOfChromeSites(target, "example"))).toEqual(["myshop.example", "shop.example"]);
    expect(page.filter((sent) => sent.method === "Network.deleteCookies")).toEqual([]);
    expect(origins()).toEqual([]);
    expect(forget).not.toHaveBeenCalled();
    const known = chrome(null, true, null, [], { name: "e", domain: "intranet" });
    expect(names(await signOutOfChromeSites(known.target, "intranet"))).not.toContain("intranet");
    const local = chrome(null, true, null, ["http://localhost:8080/", "http://app.localhost/"]);
    await signOutOfChromeSites(local.target, "localhost");
    expect(local.origins()).toEqual(expect.arrayContaining(["http://localhost:8080", "http://app.localhost"]));
  });

  it("signs out of an IPv6 address under one name, with its cookie and its storage", async () => {
    const { target, origins } = chrome(null, true, null, ["http://[::1]:3000/"], { name: "e", domain: "[::1]" });
    expect(names(await listChromeSites(target))).toContain("::1");
    expect(names(await signOutOfChromeSites(target, "::1"))).not.toContain("::1");
    expect(origins()).toEqual(["https://[::1]", "http://[::1]", "http://[::1]:3000"]);
  });

  it("answers what a closed browser held at its last visit without starting it", async () => {
    const answer = { running: false, sites: [{ site: "shop.example", cookies: 1, storage: 0 }] };
    const { target, visit } = chrome(null, true, answer);
    expect(await listChromeSites(target)).toEqual(answer);
    expect(visit).not.toHaveBeenCalled();
  });

  it.each([
    ["Storage.getCookies", (target: ChromeSitesTarget) => listChromeSites(target), "The browser did not answer. Try again."],
    ["Network.deleteCookies", (target: ChromeSitesTarget) => signOutOfChromeSites(target, "shop.example"), "The browser did not finish signing out. Look at the list, then try again."],
    ["Storage.setCookies", (target: ChromeSitesTarget) => importIntoChromeSites(target, [{ name: "x", value: SECRET, domain: "a.example", path: "/", expires: 0, httpOnly: true, secure: true, sameSite: "Lax" }]), "The browser did not take these sign-ins. Try again."],
  ])("keeps Chrome's own words out of the answer when %s fails", async (method, act, words) => {
    const error = await act(chrome(method).target).then(() => null, (thrown: unknown) => thrown as Error);
    expect(error).toMatchObject({ message: words, status: 503 });
    expect(error?.cause).toBeUndefined();
  });

  it("opens nothing for a browser that never ran", async () => {
    const { target, visit } = chrome(null, false);
    expect(await listChromeSites(target)).toEqual({ running: false, sites: [] });
    expect(await signOutOfChromeSites(target, null)).toEqual({ running: false, sites: [] });
    expect(visit).not.toHaveBeenCalled();
  });

  it("asks last before it writes sign-ins, in the same tick, and a no writes nothing and keeps its own words", async () => {
    const fresh = [{ name: "x", value: SECRET, domain: "a.example", path: "/", expires: 0, httpOnly: true, secure: true, sameSite: "Lax" as const }];
    const { target, root, visit } = chrome();
    const sent = () => root.some(({ method }) => method === "Storage.setCookies");
    await expect(importIntoChromeSites(target, fresh, () => { expect(visit).toHaveBeenCalled(); throw new Error("changed"); })).rejects.toThrow("changed");
    expect(sent()).toBe(false);
    let sentByThen: boolean | null = null;
    // A microtask runs as soon as the import waits for anything, so it sees no write if a wait comes before it.
    await importIntoChromeSites(target, fresh, () => { queueMicrotask(() => { sentByThen = sent(); }); });
    expect(sentByThen).toBe(true);
  });
});
