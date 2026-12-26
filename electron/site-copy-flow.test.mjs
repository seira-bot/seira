import { describe, expect, it, vi } from "vitest";

import { SITE_COPY_LIMITS } from "../server/browser/site-copy-rules.ts";
import { CONSENT_AFTER_MS, createSiteCopyFlow, MAX_SITES } from "./site-copy-flow.mjs";

const site = (name, refused = null) => ({ site: name, cookies: 1, refused, suggested: false });

/** The world a flow sees, which a test can change between two steps. */
function world() {
  const here = { name: "Office", origin: "https://office.example.com" };
  const w = {
    server: here, serverId: "s-1", boxed: true, clock: 0, listed: 0, sends: [], opens: 0, closes: 0,
    bots: [{ id: "pepper", name: "Pepper", browser: "work", shared: [{ id: "pepper", name: "Pepper" }, { id: "scout", name: "Scout" }] }, { id: "iris", name: "Iris", browser: null, shared: [{ id: "iris", name: "Iris" }] }],
    profiles: [{ id: "chrome:Default", name: "Personal", browserName: "Chrome", lastUsed: true }],
    sites: [site("shop.example.com"), site("news-site.org"), site("google.com", "email")],
    opened: null, result: { ok: true, sites: 1, cookies: 2, skipped: 0 },
  };
  const states = [];
  w.flow = createSiteCopyFlow({
    server: () => w.server, now: () => w.clock, show: (state) => states.push(state),
    read: async () => (typeof w.facts === "string" ? { ok: false, problem: w.facts } : { ok: true, id: w.serverId, boxed: w.boxed, bots: structuredClone(w.bots), leftOut: false }),
    open: () => { w.opens += 1; return w.opened ?? {
      ok: true, origin: here.origin, close: () => { w.closes += 1; },
      profiles: async () => ({ ok: true, value: structuredClone(w.profiles) }),
      sites: async () => w.unreadable ?? { ok: true, value: { listing: `list-${w.listed += 1}`, sites: structuredClone(w.sites) } },
      send: async (input) => { w.sends.push(input); w.onSend?.(); return w.result; },
    }; },
  });
  w.state = () => states.at(-1);
  w.consent = async (sites = ["shop.example.com", "news-site.org"]) => {
    await w.flow.begin();
    await w.flow.act({ do: "choose", profile: "chrome:Default", bot: "pepper" });
    await w.flow.act({ do: "sites", sites });
    expect(w.state()).toMatchObject({ step: "consent", changed: [] });
    w.clock += CONSENT_AFTER_MS;
  };
  return w;
}

it("takes as many sites as one copy may have", () => {
  expect(MAX_SITES).toBe(SITE_COPY_LIMITS.sites);
});

it("reads everything again just before the send, so a list that ran out while the person read costs nothing", async () => {
  const w = world();
  await w.consent();
  await w.flow.act({ do: "copy" });
  expect(w.sends).toEqual([{ target: { bot: "pepper" }, listing: "list-2", sites: ["shop.example.com", "news-site.org"], seen: { bots: ["pepper", "scout"], boxed: true } }]);
  expect(w.state()).toMatchObject({ step: "done", result: w.result });
});

it.each([
  ["server", "answers as another server", (w) => { w.serverId = "s-2"; }],
  ["server", "has another name here", (w) => { w.server = { ...w.server, name: "Studio" }; }],
  ["profile", "has another name", (w) => { w.profiles[0].name = "Work"; }],
  ["bot", "has another name", (w) => { w.bots[0].name = "Salt"; }],
  ["bot", "has another browser", (w) => { w.bots[0].browser = "home"; }],
  ["bots", "gets one more", (w) => { w.bots[0].shared.push({ id: "iris", name: "Iris" }); }],
  ["bots", "loses one", (w) => { w.bots[0].shared.pop(); }],
  ["bots", "swaps one for another of the same name", (w) => { w.bots[0].shared[1].id = "scout-2"; }],
  ["box", "is off now", (w) => { w.boxed = false; }],
  ["box", "is on now", (w) => { w.boxed = true; }, (w) => { w.boxed = false; }],
  ["sites", "loses one", (w) => { w.sites.splice(1, 1); }],
  ["sites", "has one that may not be copied any more", (w) => { w.sites[1].refused = "financial"; }],
])("asks again when the %s %s", async (what, _change, change, before) => {
  const w = world();
  before?.(w);
  await w.consent();
  change(w);
  await w.flow.act({ do: "copy" });
  expect(w.sends).toEqual([]);
  expect(w.state()).toMatchObject({ step: "consent", changed: [what] });

  // The new screen says what is so now, and only that is sent.
  const { terms } = w.state();
  w.clock += CONSENT_AFTER_MS;
  await w.flow.act({ do: "copy" });
  expect(w.sends).toEqual([expect.objectContaining({ sites: terms.sites })]);
  expect(w.state().step).toBe("done");
});

describe("when the server says after Copy that something changed", () => {
  const refuse = async (w, changed, change = () => {}) => {
    await w.consent();
    w.result = { ok: false, problem: "changed", status: 409, changed };
    w.onSend = () => change(w);
    await w.flow.act({ do: "copy" });
  };

  it("shows the consent screen again with what is so now, and sends only after a new yes", async () => {
    const w = world();
    await refuse(w, ["bots"], () => { w.bots[0].shared.push({ id: "iris", name: "Iris" }); });
    expect(w.state()).toMatchObject({ step: "consent", changed: ["bots"] });
    expect(w.state().terms.bot.shared.map(({ id }) => id)).toEqual(["pepper", "scout", "iris"]);
    expect(w.opens, "a copy sends once").toBe(2);
    w.result = { ok: true, sites: 2, cookies: 2, skipped: 0 };
    await w.flow.act({ do: "copy" });
    expect(w.sends, "a second click agrees to nothing").toHaveLength(1);
    w.clock += CONSENT_AFTER_MS;
    await w.flow.act({ do: "copy" });
    expect(w.sends[1].seen).toEqual({ bots: ["pepper", "scout", "iris"], boxed: true });
    expect(w.state().step).toBe("done");
  });

  it("asks again also when everything reads as before by then", async () => {
    const w = world();
    await refuse(w, ["box"]);
    expect(w.state()).toMatchObject({ step: "consent", changed: ["box"] });
    expect(w.sends).toHaveLength(1);
  });

  it("names the reason when the server takes no copy any more", async () => {
    const w = world();
    await refuse(w, ["bot"], () => { w.facts = "newBrowser"; });
    expect(w.state()).toMatchObject({ step: "stopped", problem: "newBrowser" });
  });

  it("says that nothing was copied when the page crashed meanwhile, and opens no new copy", async () => {
    const w = world(), answer = Promise.withResolvers();
    await w.consent();
    w.result = answer.promise;
    const sending = w.flow.act({ do: "copy" });
    await vi.waitFor(() => expect(w.sends).toHaveLength(1));
    expect(w.flow.crashed()).toBe(true);
    answer.resolve({ ok: false, problem: "changed", changed: ["bots"] });
    await sending;
    expect(w.state()).toMatchObject({ step: "stopped", problem: "changed" });
    expect(w.opens).toBe(1);
  });
});

it("does not ask again for a change the person did not agree to anyway, and never adds a site", async () => {
  const w = world();
  await w.consent(["news-site.org"]);
  w.sites.unshift(site("new-shop.org"));
  w.bots[1].name = "Ivy";
  w.bots[0].shared.reverse();
  w.profiles.push({ id: "chrome:Profile 1", name: "Other", browserName: "Chrome", lastUsed: false });
  await w.flow.act({ do: "copy" });
  expect(w.sends.map(({ sites }) => sites)).toEqual([["news-site.org"]]);
});

it.each([
  ["the bot", (w) => { w.bots.shift(); }, { step: "choose", bot: "iris", notice: { problem: "gone" } }],
  ["the browser profile", (w) => { w.profiles[0] = { ...w.profiles[0], id: "chrome:Profile 2" }; }, { step: "choose", profile: "chrome:Profile 2", notice: { problem: "gone" } }],
  ["every chosen site", (w) => { w.sites = [site("new-shop.org")]; }, { step: "sites", chosen: [], notice: { problem: "badSite" } }],
  ["the server", (w) => { w.server = null; }, { step: "stopped", problem: "unknownServer" }],
  ["the last browser profile", (w) => { w.profiles = []; }, { step: "stopped", problem: "noProfile" }],
  ["the way to take a copy", (w) => { w.facts = "newBrowser"; }, { step: "stopped", problem: "newBrowser" }],
])("sends nothing when %s is gone", async (_what, change, state) => {
  const w = world();
  await w.consent();
  change(w);
  await w.flow.act({ do: "copy" });
  expect(w.sends).toEqual([]);
  expect(w.state()).toMatchObject(state);
});

it("takes only a step of the screen on show, and only sites and bots it listed", async () => {
  const w = world();
  await w.flow.begin();
  for (const action of [{ do: "copy" }, { do: "sites", sites: ["shop.example.com"] }, { do: "again" }, { do: "constructor" }, { do: "choose", profile: "chrome:Default", bot: "nobody" }, { do: "choose", profile: "elsewhere", bot: "pepper" }, null, "copy"]) await w.flow.act(action);
  expect(w.state().step).toBe("choose");
  await w.flow.act({ do: "choose", profile: "chrome:Default", bot: "pepper" });
  w.sites = Array.from({ length: MAX_SITES + 1 }, (_, i) => site(`shop${i}.org`));
  for (const sites of [[], null, "shop.example.com", ["google.com"], ["shop.example.com", "elsewhere.org"], ["shop.example.com", "shop.example.com"]]) await w.flow.act({ do: "sites", sites });
  expect(w.state().step).toBe("sites");
  await w.flow.act({ do: "back" });
  await w.flow.act({ do: "choose", profile: "chrome:Default", bot: "pepper" });
  await w.flow.act({ do: "sites", sites: w.sites.map((entry) => entry.site) });
  expect(w.state().step, "more than one copy may have").toBe("sites");
  await w.flow.act({ do: "sites", sites: w.sites.slice(1).map((entry) => entry.site) });
  expect(w.state().step).toBe("consent");
});

it("keeps what the person picked on the way back, and asks for consent anew", async () => {
  const w = world();
  await w.consent();
  await w.flow.act({ do: "back" });
  expect(w.state()).toMatchObject({ step: "sites", chosen: ["shop.example.com", "news-site.org"] });
  await w.flow.act({ do: "back" });
  expect(w.state()).toMatchObject({ step: "choose", bot: "pepper", profile: "chrome:Default" });
  expect(w.sends).toEqual([]);
});

it("stays with the choice when one browser profile can't be read", async () => {
  const w = world();
  await w.flow.begin();
  w.unreadable = { ok: false, problem: "browser", message: "This Chrome profile is too large to import." };
  await w.flow.act({ do: "choose", profile: "chrome:Default", bot: "pepper" });
  expect(w.state()).toMatchObject({ step: "choose", busy: false, notice: { problem: "browser", message: "This Chrome profile is too large to import." } });
  w.unreadable = { ok: false, problem: "failed" };
  await w.flow.act({ do: "choose", profile: "chrome:Default", bot: "pepper" });
  expect(w.state()).toMatchObject({ step: "stopped", problem: "failed" });
});

it.each(["platform", "notHttps", "certificate"])("stops at once when the copy can't open: %s", async (problem) => {
  const w = world();
  w.opened = { ok: false, problem };
  await w.flow.begin();
  expect(w.state()).toMatchObject({ step: "stopped", problem });
});

it("draws nothing for a person who left while it was reading", async () => {
  const w = world();
  await w.consent();
  const reading = w.flow.act({ do: "copy" }), drawn = w.state();
  expect(drawn.step).toBe("copying");
  expect(w.flow.leave()).toBe(true);
  await reading;
  expect(w.state()).toBe(drawn);
  expect(w.sends).toEqual([]);
  expect(w.closes).toBeGreaterThan(0);
});

it("says how a copy ended that was on its way when the person left, but only when sign-ins went or may have gone", async () => {
  for (const [result, shown] of [[{ ok: true, sites: 1, cookies: 1, skipped: 0 }, "done"], [{ ok: false, problem: "unconfirmed" }, "stopped"], [{ ok: false, problem: "closed" }, null], [{ ok: false, problem: "refused", status: 403 }, null], [{ ok: false, problem: "changed", changed: ["bots"] }, null]]) {
    const w = world(), answer = Promise.withResolvers();
    await w.consent();
    w.result = answer.promise;
    const sending = w.flow.act({ do: "copy" });
    await vi.waitFor(() => expect(w.sends).toHaveLength(1));
    expect(w.flow.leave()).toBe(false);
    answer.resolve(result);
    await sending;
    expect(w.state()?.step ?? null).toBe(shown);
  }
});

it("says that nothing went when the person came back before the copy ended", async () => {
  const w = world(), answer = Promise.withResolvers();
  await w.consent();
  w.result = answer.promise;
  const sending = w.flow.act({ do: "copy" });
  await vi.waitFor(() => expect(w.sends).toHaveLength(1));
  w.flow.leave();
  w.flow.returned();
  answer.resolve({ ok: false, problem: "closed" });
  await sending;
  expect(w.state()).toMatchObject({ step: "stopped", problem: "closed" });
});
