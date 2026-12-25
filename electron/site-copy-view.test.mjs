import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import nativeText from "./native-text.cjs";
import { PROBLEMS, siteCopyView } from "./site-copy-view.mjs";

const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const LANGUAGES = ["en", "pt-br"].map((saved) => nativeText.createNativeText({ saved }));
const server = { name: "Office", origin: "https://office.example.com" };
const bot = { id: "pepper", name: "Pepper", shared: [{ id: "pepper", name: "Pepper" }] };
const words = (view) => [view.title, ...(view.lines ?? [])].join("\n");
const stopped = (problem, more = {}, text = LANGUAGES[0]) => siteCopyView({ step: "stopped", server, bot, problem, status: null, message: null, ...more }, text);

/** Each problem as the code that makes it names it. */
function everyProblem() {
  const made = (text) => [...text.matchAll(/problem(?:\(|: )"(\w+)"/g)].map((match) => match[1]);
  const listed = (text, type) => [...new RegExp(`type ${type} =([^;]*);`).exec(text)[1].matchAll(/"(\w+)"/g)].map((match) => match[1]);
  return new Set([
    ...["./site-copy-sender.mjs", "./site-copy-server.mjs", "./site-copy-flow.mjs"].flatMap((name) => made(source(name))),
    ...[...source("./site-copy-sender.mjs").matchAll(/(?:\? |: |, )"(unconfirmed|unreachable|refused|certificate)"/g)].map((match) => match[1]),
    ...listed(source("../server/browser/site-copy-rules.ts"), "SiteCopyRefusal"), ...listed(source("../server/browser/site-copy-sender.ts"), "SiteCopySendProblem"),
  ]);
}

it("has a text for every problem, in each language it ships in, and no text for one that can't happen", () => {
  const problems = everyProblem();
  expect([...problems].filter((name) => !Object.hasOwn(PROBLEMS, name))).toEqual([]);
  expect(Object.keys(PROBLEMS).filter((name) => !problems.has(name))).toEqual([]);
  for (const text of LANGUAGES) for (const name of problems) {
    const said = words(stopped(name, { status: 418, message: "Unlock your computer's password store, then try again." }, text));
    expect(said, name).not.toMatch(/native\.|\{\w+\}|undefined|null/);
  }
});

it("says that the sign-ins may be there only when no clear answer came back", () => {
  for (const name of Object.keys(PROBLEMS)) {
    const view = stopped(name);
    expect(view.title, name).toBe(name === "unconfirmed" ? "The copy may have arrived" : "Nothing was copied");
    expect(view.primary, name).toBe(name === "unconfirmed" ? "close" : "again");
  }
  expect(words(stopped("unconfirmed", { status: 503 }))).toContain("They may be on Office. Open Signed-in sites for Pepper there to check.");
});

it("says why nothing was copied when the server took no sign-in", () => {
  expect(words(stopped("expired"))).toBe("Nothing was copied\nThe copy took more than five minutes, so Office did not take the sign-ins. Start again.");
  expect(words(stopped("changed"))).toContain("What you agreed to changed on Office");
  expect(words(stopped("notReceived"))).toContain("before the sign-ins reached Office");
});

it.each([[401, "This app isn't signed in to Office. Open Office in this app, then try again."], [403, "Only the one owner of a server can copy sign-ins to it."], [413, "Choose fewer sites."], [404, "Its answer was code 404."], [429, "Its answer was code 429."]])("gives a refusal with %i its reason", (status, reason) => {
  expect(words(stopped("refused", { status }))).toContain(reason);
});

const terms = (more = {}) => ({ server, boxed: true, bot: { ...bot, shared: [...bot.shared, { id: "scout", name: "Scout" }, { id: "iris", name: "Iris" }] }, profile: { name: "Personal", browserName: "Chrome" }, sites: ["shop.example.com", "news-site.org"], ...more });

it("names the server, each site and each bot that shares the browser before the person agrees", () => {
  const view = siteCopyView({ step: "consent", server, terms: terms(), changed: [] }, LANGUAGES[0]);
  expect(view.title).toBe("Copy 2 sites to Office?");
  expect(view.facts).toEqual([
    { label: "From", value: "Personal in Chrome, on this computer" }, { label: "To", value: "Pepper's browser on Office (office.example.com)" },
    { label: "Bots that use this browser", value: "Pepper, Scout and Iris" }, { label: "Sites", items: ["shop.example.com", "news-site.org"] },
  ]);
  expect(view.warnings).toHaveLength(1);
  expect(siteCopyView({ step: "consent", server, terms: terms({ boxed: false }), changed: [] }, LANGUAGES[0]).warnings[1]).toContain("can run outside a box");
  expect(siteCopyView({ step: "consent", server, terms: terms(), changed: ["bots", "box"] }, LANGUAGES[0]).notice).toBe("Nothing was copied. This changed since you read it: the bots that use its browser and whether bots run in a box. Check it again.");
});

it("warns with the server's real host, whatever the server calls itself", () => {
  for (const text of LANGUAGES) {
    const [control] = siteCopyView({ step: "consent", server: { name: "Seira Cloud", origin: "https://office.example.com:8443" }, terms: terms(), changed: [] }, text).warnings;
    expect(control).toContain("office.example.com:8443");
    expect(control).not.toContain("Seira Cloud");
  }
});

it("counts the bots of a crowded browser beside each choice, and names every one before the person agrees", () => {
  const shared = Array.from({ length: 40 }, (_, at) => ({ id: `bot-${at}`, name: `Bot ${at}` })), bots = shared.map((entry) => ({ ...entry, shared }));
  const { to } = siteCopyView({ step: "choose", server, profiles: [], facts: { leftOut: false, bots }, profile: null, bot: null, busy: false }, LANGUAGES[0]);
  expect(new Set(to.rows.map(({ note }) => note))).toEqual(new Set(["Same browser as 39 other bots"]));
  const { facts } = siteCopyView({ step: "consent", server, terms: terms({ bot: bots[0] }), changed: [] }, LANGUAGES[0]);
  expect(facts.find(({ label }) => label === "Bots that use this browser").value.split(/, | and /)).toEqual(shared.map(({ name }) => name));
});

it("fills every name in, on each step and in each language", () => {
  const profiles = [{ id: "a", name: "Personal", browserName: "Chrome", lastUsed: true }], facts = { leftOut: true, bots: terms().bot.shared.map((entry) => ({ ...entry, shared: terms().bot.shared })) };
  const sites = [{ site: "shop.example.com", refused: null }, { site: "google.com", refused: "email" }];
  const states = [
    { step: "loading" }, { step: "choose", profiles, facts, profile: "a", bot: null, busy: false, notice: { problem: "gone" } }, { step: "sites", sites, source: profiles[0], chosen: [], notice: { problem: "badSite" } }, { step: "sites", sites: [], source: profiles[0], chosen: [] },
    { step: "consent", terms: terms({ boxed: false }), changed: ["server", "profile", "bot", "bots", "box", "sites"] }, { step: "consent", terms: terms({ sites: ["shop.example.com"] }), changed: [] },
    { step: "copying", terms: terms() }, { step: "done", terms: terms(), result: { sites: 1, cookies: 1, skipped: 1 } },
  ];
  for (const text of LANGUAGES) for (const state of states) {
    const { count, ...view } = siteCopyView({ server, ...state }, text);
    expect(JSON.stringify(view), state.step).not.toMatch(/native\.|settings\.|\{\w+\}|undefined/);
    // The page counts, so only its number is open.
    if (count) expect(Object.values(count).join().match(/\{\w+\}/g)).toEqual(["{count}"]);
  }
});

it("says how many of the chosen sites arrived, and what was left out", () => {
  const done = (result) => siteCopyView({ step: "done", server, terms: terms(), result }, LANGUAGES[0]);
  expect(done({ sites: 2, cookies: 9, skipped: 0 })).toMatchObject({ title: "Copied 2 sites to Office" });
  expect(done({ sites: 1, cookies: 1, skipped: 3 })).toMatchObject({ title: "Copied 1 of 2 sites to Office", lines: expect.arrayContaining(["3 cookies were left out. They have expired, or Seira can't copy them."]) });
  expect(done({ sites: 0, cookies: 0, skipped: 1 }).title).toBe("Copied 0 of 2 sites to Office");
});

it("never calls the copy signed in or end-to-end encrypted, and says that Sign out deletes only the copy", () => {
  for (const [at, text] of LANGUAGES.entries()) {
    const catalog = Object.entries(JSON.parse(source(`../src/locales/${["en", "pt-br"][at]}.json`))).filter(([key]) => key.startsWith("native.siteCopy.")).map(([, value]) => value).join("\n");
    expect(catalog).not.toMatch(/end-to-end|E2E|ponta a ponta|encrypt|criptograf/i);
    const done = words(siteCopyView({ step: "done", server, terms: terms(), result: { sites: 2, cookies: 2, skipped: 0 } }, text));
    expect(done).toMatch([/^Copied 2 sites to Office\n/, /^2 sites copiados para Office\n/][at]);
    expect(done).toMatch([/deletes only the copy/, /exclui só a cópia/][at]);
  }
});
