// Signed-in sites on the bots' new browser, on real Chrome: listed, imported and signed out of while it runs and while it
// is closed, and what is left after it starts again. Every sign-in here is made up.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ImportCookie } from "../browser-sites.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { FixtureServer } from "./cdp/testing/fixtures.ts";
import { CHROME } from "./cdp/testing/real-chrome.ts";
import { importIntoChromeSites, listChromeSites, signOutOfChromeSites, type ChromeSitesTarget } from "./chrome-sites.ts";
import { profileDir } from "./chrome/profile.ts";
import type { BrowserTarget } from "./service.ts";
import { checkSiteCopy } from "./site-copy-rules.ts";
import { startService, type RealService } from "./testing/real-service.ts";

const suite = CHROME ? describe : describe.skip;
const DAY = 24 * 60 * 60;
const VALUE = "made-up-value-7f3a";

interface StoredCookie { name: string; value: string; domain: string; expires: number; session: boolean }

suite("the signed-in sites of the new browser on real Chrome", () => {
  let fx: FixtureServer;
  let real: RealService;
  let bots = 0;
  const lines: string[] = [];

  beforeAll(async () => {
    fx = await FixtureServer.start();
    real = await startService({ log: (line) => lines.push(line) });
  }, hostTimeout(240_000));
  afterAll(async () => {
    await real?.close();
    await fx?.close();
  });

  const bot = (): BrowserTarget => ({ session: `sites-${++bots}`, key: `bot:sites-${bots}` });
  const sitesOf = (target: BrowserTarget): ChromeSitesTarget => ({
    session: target.session,
    used: () => existsSync(profileDir(real.dataDir, target.key)),
    remembered: () => real.service.remembered(target),
    visit: (act) => real.service.visit(target, act),
  });
  const cookie = (domain: string, more: Partial<ImportCookie> = {}): ImportCookie =>
    ({ name: "sid", value: VALUE, domain, path: "/", expires: Date.now() / 1000 + 5 * DAY, httpOnly: true, secure: true, sameSite: "Lax", ...more });
  const stored = (target: BrowserTarget) => real.service.visit(target, async ({ browser }) =>
    (await browser.connection.root.send<{ cookies: StoredCookie[] }>("Storage.getCookies")).cookies);
  const names = (answer: { sites: Array<{ site: string }> }) => answer.sites.map((entry) => entry.site);
  const state = async (target: BrowserTarget, running: boolean) => {
    if (running) await real.call(target, "agent_browser_open", { url: "about:blank" });
    else await real.service.close(target.session);
    expect(real.service.runs(target.session)).toBe(running);
  };
  /** A page that shows what an earlier page of its own kept, and signs in only at ?in. */
  const signInPage = (path: string) => fx.route(path, (_request, url) => ({
    body: `<!doctype html><title>${path.slice(1)}</title><script>
      if (location.search === "?in") { localStorage.setItem("token", "${VALUE}"); sessionStorage.setItem("token", "${VALUE}"); }
    </script>`,
    ...(url.searchParams.has("in") ? { headers: { "set-cookie": `sid=${VALUE}; Max-Age=864000; Path=/` } } : {}),
  }));
  const kept = (target: BrowserTarget) => real.read<[string, string | null, string | null]>(target, `[document.cookie, localStorage.getItem("token"), sessionStorage.getItem("token")]`);

  for (const running of [true, false]) {
    const when = running ? "running" : "closed";

    it(`imports, lists and signs out one site of a ${when} browser, and leaves it ${when}`, async () => {
      const target = bot();
      await state(target, running);
      const sites = sitesOf(target);
      expect(await importIntoChromeSites(sites, [cookie(".shop.example"), cookie("forum.example", { name: "a" }), cookie("app.forum.example", { name: "b", secure: false })]))
        .toEqual({ running, sites: [{ site: "forum.example", cookies: 2, storage: 0 }, { site: "shop.example", cookies: 1, storage: 0 }] });
      expect(real.service.runs(target.session)).toBe(running);
      expect(names(await listChromeSites(sites))).toEqual(["forum.example", "shop.example"]);
      expect(names(await signOutOfChromeSites(sites, "nowhere.example"))).toEqual(["forum.example", "shop.example"]);
      expect(names(await signOutOfChromeSites(sites, "forum.example"))).toEqual(["shop.example"]);
      expect(real.service.runs(target.session)).toBe(running);

      await real.service.close(target.session);
      expect((await stored(target)).map((one) => one.domain)).toEqual([".shop.example"]);
      expect(await signOutOfChromeSites(sites, null)).toEqual({ running: false, sites: [] });
      expect(await stored(target)).toEqual([]);
    }, hostTimeout(120_000));

    for (const everything of [true, false]) {
      it(`leaves nothing of a site after a ${when} browser signed out of ${everything ? "every site" : "it"} and started again`, async () => {
        const target = bot();
        const page = signInPage(`/${when}-${everything ? "all" : "one"}`);
        const sites = sitesOf(target);
        await real.call(target, "agent_browser_open", { url: `${page}?in` });
        await real.call(target, "agent_browser_open", { url: page });
        expect(await kept(target)).toEqual([`sid=${VALUE}`, VALUE, VALUE]);
        if (!running) await real.service.close(target.session);

        const before = await listChromeSites(sites);
        expect(before.sites).toEqual([{ site: "127.0.0.1", cookies: 1, storage: running ? 1 : 0 }]);
        expect(await signOutOfChromeSites(sites, everything ? null : "127.0.0.1")).toEqual({ running, sites: [] });

        await real.service.close(target.session);
        await real.call(target, "agent_browser_status");
        await real.call(target, "agent_browser_open", { url: page });
        expect(await kept(target)).toEqual(["", null, null]);
      }, hostTimeout(120_000));
    }
  }

  for (const running of [true, false]) it(`clears, with every site, one that kept only storage and is open nowhere in a ${running ? "running" : "closed"} browser`, async () => {
    const target = bot();
    const page = fx.route(`/storage-only-${running}`, { body: `<!doctype html><title>storage</title><script>if (location.search === "?in") localStorage.setItem("token", "${VALUE}")</script>` });
    await real.call(target, "agent_browser_open", { url: `${page}?in` });
    await real.call(target, "agent_browser_open", { url: "about:blank" });
    if (!running) await real.service.close(target.session);
    await signOutOfChromeSites(sitesOf(target), null);
    await real.call(target, "agent_browser_open", { url: page });
    expect(await real.read(target, `localStorage.getItem("token")`)).toBeNull();
  }, hostTimeout(120_000));

  for (const closes of [true, false]) it(`signs out of a site that kept only storage and left the list since, because ${closes ? "the browser closed" : "its tab moved on"}`, async () => {
    const target = bot();
    const page = fx.route(`/left-the-list-${closes}`, { body: `<!doctype html><title>storage</title><script>if (location.search === "?in") localStorage.setItem("token", "${VALUE}")</script>` });
    await real.call(target, "agent_browser_open", { url: `${page}?in` });
    expect(names(await listChromeSites(sitesOf(target)))).toEqual(["127.0.0.1"]);
    if (closes) await real.service.close(target.session);
    else await real.call(target, "agent_browser_open", { url: "about:blank" });
    expect(await signOutOfChromeSites(sitesOf(target), "127.0.0.1")).toEqual({ running: !closes, sites: [] });
    await real.call(target, "agent_browser_open", { url: page });
    expect(await real.read(target, `localStorage.getItem("token")`)).toBeNull();
  }, hostTimeout(120_000));

  it("gives a closed browser its tabs back after a list and an import, with what they keep", async () => {
    const target = bot();
    const page = signInPage("/tabs");
    await real.call(target, "agent_browser_open", { url: `${page}?in` });
    await real.call(target, "agent_browser_open", { url: page });
    await real.service.close(target.session);
    await listChromeSites(sitesOf(target));
    await importIntoChromeSites(sitesOf(target), [cookie("shop.example")]);
    expect(real.text(await real.call(target, "agent_browser_status"))).toContain(page);
    expect(await kept(target)).toEqual([`sid=${VALUE}`, VALUE, VALUE]);
  }, hostTimeout(120_000));

  for (const running of [true, false]) {
    it(`never keeps a copied cookie longer than 30 days in a ${running ? "running" : "closed"} browser, also after it starts again`, async () => {
      const target = bot();
      await state(target, running);
      const now = Date.now() / 1000;
      const copy = checkSiteCopy({ sites: ["shop.example.com"], cookies: [
        cookie("shop.example.com", { name: "long", expires: now + 300 * DAY }),
        cookie("shop.example.com", { name: "endless", expires: -1 }),
        cookie("shop.example.com", { name: "short", expires: now + 2 * DAY }),
      ] }, now);
      if (!copy.ok) throw new Error(copy.reason);
      await importIntoChromeSites(sitesOf(target), copy.cookies);
      for (const restarts of [0, 1]) {
        if (restarts) {
          await real.service.close(target.session);
          await real.call(target, "agent_browser_status");
        }
        const cookies = await stored(target);
        expect(cookies.map((one) => one.name).sort()).toEqual(["endless", "long", "short"]);
        for (const one of cookies) {
          expect(one.session).toBe(false);
          expect(one.expires).toBeLessThanOrEqual(now + 30 * DAY + 1);
          expect(one.expires).toBeGreaterThan(now + DAY);
        }
      }
    }, hostTimeout(120_000));
  }

  it("makes a bot's call wait for a list on its closed browser, and then opens it", async () => {
    const target = bot();
    await state(target, false);
    await importIntoChromeSites(sitesOf(target), [cookie("shop.example")]);
    const [listed, lists, opened] = await Promise.all([
      listChromeSites(sitesOf(target)), listChromeSites(sitesOf(target)), real.call(target, "agent_browser_status"),
    ]);
    expect(names(listed)).toEqual(["shop.example"]);
    expect(names(lists)).toEqual(["shop.example"]);
    expect(opened.isError).toBeFalsy();
    expect(real.service.runs(target.session)).toBe(true);
  }, hostTimeout(120_000));

  it("answers a browser that never ran without starting one", async () => {
    const target = bot();
    expect(await listChromeSites(sitesOf(target))).toEqual({ running: false, sites: [] });
    expect(await signOutOfChromeSites(sitesOf(target), null)).toEqual({ running: false, sites: [] });
    expect(existsSync(profileDir(real.dataDir, target.key))).toBe(false);
  });

  it("says in its own words that Chrome refused a cookie, and logs nothing of it", async () => {
    const target = bot();
    const refused = importIntoChromeSites(sitesOf(target), [cookie("shop.example", { name: "__Host-secretname", path: "/private-path" })]);
    await expect(refused).rejects.toThrow("The browser did not take these sign-ins. Try again.");
    expect(lines.join("\n")).not.toMatch(new RegExp(`${VALUE}|secretname|private-path|sid`));
  }, hostTimeout(60_000));
});
