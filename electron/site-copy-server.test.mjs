import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { MAX_BOTS, plainName, readCopyServer } from "./site-copy-server.mjs";
import { serverFacts } from "./site-copy.test.fixture.mjs";

const ORIGIN = "https://office.example.com";

const DOES = { comparesSeen: true, copiesToNewBrowser: true };
/** A server that says `facts`, with `status` for the routes that answer another way. `does`: what its copy route says. */
function server(change = () => {}, status = {}, does = DOES) {
  const facts = serverFacts();
  change(facts);
  const says = { "/api/auth/session": facts.session, "/api/config": facts.config, "/api/bots?messages=0": facts.bots };
  return vi.fn(async (url) => {
    const route = url.slice(ORIGIN.length), code = status[route] ?? (route.endsWith("/ticket") ? 400 : 200);
    if (code instanceof Error) throw code;
    return new Response(JSON.stringify(code === 200 ? says[route] : { error: "words of the server", ...(route.endsWith("/ticket") ? does : {}) }), { status: code });
  });
}
const TICKET = "/api/browser-sites/copy/ticket";

it("names the bots a copy can go to, and with each every bot in the same browser", async () => {
  const fetch = server(({ bots }) => bots.bots.push(
    { id: "off", name: "Off", browser: false, browserProfile: "work" }, { id: "gone", name: "Gone", browserProfile: "deleted-profile" }, { id: "guest", name: "Guest", browserProfile: "guest" },
    { id: "old", name: "Old", hidden: true, browserProfile: "work" }, { id: "moved", name: "Moved", movedTo: { state: "done" } },
  ));
  const read = await readCopyServer(ORIGIN, fetch);
  expect(read).toMatchObject({ ok: true, id: serverFacts().session.environmentId, boxed: true, leftOut: true });
  expect(read.bots.map(({ name, shared }) => [name, shared.map((bot) => bot.name)])).toEqual([
    ["Pepper", ["Pepper", "Scout", "Off", "Old"]], ["Scout", ["Pepper", "Scout", "Off", "Old"]], ["Iris", ["Iris"]], ["Gone", ["Gone"]],
  ]);
  // Its questions say nothing about this computer.
  expect(fetch.mock.calls.map(([url, init]) => [init.method, url.slice(ORIGIN.length), init.body])).toEqual([
    ["GET", "/api/auth/session", undefined], ["POST", TICKET, "{}"], ["GET", "/api/config", undefined], ["GET", "/api/bots?messages=0", undefined],
  ]);
});

it("keeps one list for each browser, and refuses a list with more bots than a workspace can hold", async () => {
  const crowd = (count) => server(({ bots }) => { bots.bots = Array.from({ length: count }, (_, at) => ({ id: `bot-${at}`, name: `Bot ${at}`, browserProfile: "work" })); });
  const { bots } = await readCopyServer(ORIGIN, crowd(MAX_BOTS));
  expect(bots).toHaveLength(MAX_BOTS);
  expect(bots[0].shared).toHaveLength(MAX_BOTS);
  expect(new Set(bots.map(({ shared }) => shared)).size, "a list for each bot grows with the square of the bots").toBe(1);
  expect(await readCopyServer(ORIGIN, crowd(MAX_BOTS + 1))).toEqual({ ok: false, problem: "longList" });
  const most = /const MAX_WORKSPACE_BOTS = (\d+);/.exec(readFileSync(new URL("../server/index.ts", import.meta.url), "utf8"));
  expect(MAX_BOTS).toBeGreaterThanOrEqual(Number(most[1]));
});

it.each([
  ["/api/bots?messages=0", "longList", 8], ["/api/config", "badAnswer", 1], ["/api/auth/session", "badAnswer", 1],
])("stops reading %s when it is too long", async (route, problem, megabytes) => {
  const honest = server(), piece = new Uint8Array(256 * 1024).fill(32);
  let read = 0;
  const endless = new ReadableStream({ pull(stream) { if (read >= 40 * 1024 * 1024) return stream.close(); read += piece.length; stream.enqueue(piece); } });
  expect(await readCopyServer(ORIGIN, async (url, init) => (url === `${ORIGIN}${route}` ? new Response(endless) : honest(url, init)))).toEqual({ ok: false, problem });
  expect(read).toBeGreaterThan(megabytes * 1024 * 1024);
  expect(read).toBeLessThan((megabytes + 1) * 1024 * 1024);
});

it.each([
  ["without a mark that turns words around", "Pep\u061cper", "Pepper"], ["without an isolate and a joiner", "Pep\u2067per\u200d", "Pepper"], ["without a filler", "\u3164Pepper\uffa0", "Pepper"],
  ["without a soft hyphen", "Pep\u00adper", "Pepper"], ["without tag characters", "Pepper\u{e0041}\u{e0042}", "Pepper"],
  ["by its id: a filler", "\u3164", "bot-1"], ["by its id: several unseen marks", "\u00ad\u061c\u{e0020}\u200b", "bot-1"], ["by its id: blank Braille", "\u2800\u2800", "bot-1"], ["by its id: an accent alone", "\u0301", "bot-1"],
  ["by its id: spaces", " \u2003\u00a0", "bot-1"], ["by its id: a word behind 5,000 fillers", `${"\u3164".repeat(5_000)}Pepper`, "bot-1"], ["by its id: a number", 7, "bot-1"],
  ["with an emoji of two that are joined", "\u{1f469}\u200d\u{1f4bb} Dev", "\u{1f469}\u200d\u{1f4bb} Dev"], ["with an emoji and its variation selector", "\u2764\ufe0f Shop", "\u2764\ufe0f Shop"],
  ["with a keycap", "1\ufe0f\u20e3 First", "1\ufe0f\u20e3 First"], ["with only an emoji", "\u{1f916}", "\u{1f916}"],
])("shows a name %s", (_how, name, shown) => {
  expect(plainName(name, "bot-1")).toBe(shown);
});

it("never shows a bot as nothing, also when its id can't be seen either", () => {
  expect(plainName("\u3164", "\u{e0041}")).toBe("?");
});

it("leaves out a bot that uses the person's own Chrome", async () => {
  const mine = (facts) => { facts.config.browserProfiles[0].browser = "chrome"; };
  const names = async (change) => (await readCopyServer(ORIGIN, server(change))).bots.map(({ name }) => name);
  expect(await names((facts) => { mine(facts); facts.config.browserEngine.myChrome = true; })).toEqual(["Iris"]);
  expect(await names(mine), "no Chrome to use there: the built-in browser runs it").toEqual(["Pepper", "Scout", "Iris"]);
});

it("counts every bot as able to leave the box unless the server says that all run in one", async () => {
  for (const value of [undefined, false, "yes", 1]) {
    expect(await readCopyServer(ORIGIN, server(({ config }) => { config.botsBoxed = value; }))).toMatchObject({ ok: true, boxed: false });
  }
});

it("takes a name as one short line of plain text, and an odd list as no list", async () => {
  const { bots } = await readCopyServer(ORIGIN, server((facts) => { facts.bots.bots = [null, "x", { id: "a", name: "Pep\u202eper\u0000\n" }, { id: "b", name: "x".repeat(5_000) }, { id: "c" }, { id: "../d", name: "No" }, { id: 5, name: "Five" }]; }));
  expect(bots.map(({ name }) => name)).toEqual(["Pepper", "x".repeat(80), "c"]);
  for (const list of [undefined, {}, "x", []]) {
    expect(await readCopyServer(ORIGIN, server((facts) => { facts.bots.bots = list; }))).toEqual({ ok: false, problem: "noBot" });
  }
});

it.each([
  ["signedOut", undefined, { "/api/auth/session": 401 }],
  ["signedOut", undefined, { "/api/auth/session": 403 }],
  ["badAnswer", undefined, { "/api/auth/session": 502 }],
  ["badAnswer", ({ session }) => { session.kind = "loopback"; }],
  ["notOwner", ({ session }) => { delete session.own; }],
  ["oldServer", undefined, { [TICKET]: 404 }],
  ["httpsUnseen", undefined, { [TICKET]: 403 }],
  ["badAnswer", undefined, { [TICKET]: 500 }],
  ["badAnswer", undefined, { [TICKET]: 200 }],
  ["browserOff", ({ config }) => { config.features.browser = false; config.browserEngine.engine = "chrome"; }],
  ["browserOff", ({ config }) => { config.browserEngine.kind = "unavailable"; }],
  ["browserOff", ({ config }) => { Object.assign(config.browserEngine, { engine: "chrome", kind: "unavailable" }); }],
  ["noBot", ({ bots }) => { for (const bot of bots.bots) bot.browser = false; }],
  ["unreachable", undefined, { "/api/auth/session": new Error("net::ERR_CONNECTION_REFUSED") }],
  ["unreachable", undefined, { "/api/config": new Error("net::ERR_CONNECTION_RESET") }],
  ["certificate", undefined, { "/api/auth/session": new Error("net::ERR_CERT_DATE_INVALID") }],
])("says %s", async (problem, change, status) => {
  expect(await readCopyServer(ORIGIN, server(change, status))).toEqual({ ok: false, problem });
});

it("stops at an older server, which would not compare what the person saw", async () => {
  expect(await readCopyServer(ORIGIN, server(undefined, {}, {}))).toEqual({ ok: false, problem: "oldServer" });
});

it("lets a copy go to a server with the new browser only when the server says that it takes one", async () => {
  const newBrowser = ({ config }) => { config.browserEngine.engine = "chrome"; };
  expect(await readCopyServer(ORIGIN, server(newBrowser))).toMatchObject({ ok: true, bots: [{ id: "pepper" }, { id: "scout" }, { id: "iris" }] });
  for (const copiesToNewBrowser of [undefined, false, null, "true", 1]) {
    const does = { ...DOES, copiesToNewBrowser };
    expect(await readCopyServer(ORIGIN, server(newBrowser, {}, does)), String(copiesToNewBrowser)).toEqual({ ok: false, problem: "newBrowser" });
    expect(await readCopyServer(ORIGIN, server(undefined, {}, does)), "agent-browser there needs nothing new").toMatchObject({ ok: true });
  }
});

it("asks a server that is not the person's own nothing more", async () => {
  const fetch = server(({ session }) => { delete session.own; });
  await readCopyServer(ORIGIN, fetch);
  expect(fetch).toHaveBeenCalledTimes(1);
});
