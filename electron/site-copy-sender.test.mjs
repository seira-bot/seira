import { readdirSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSiteCopyTransfers, openSiteCopy } from "../server/browser/site-copy-transfer.ts";
import { json, readBody } from "../server/harness/http.ts";
import * as fixture from "./site-copy.test.fixture.mjs";
import { SECRETS, serverFacts, VALUE, WORKER } from "./site-copy.test.fixture.mjs";
import { acceptsBadCertificates, createSiteCopy, siteCopyWorkerEntry } from "./site-copy-sender.mjs";

const TICKET = "/api/browser-sites/copy/ticket", COPY = "/api/browser-sites/copy";
/** What serverFacts() shows for Pepper. */
const SEEN = { bots: ["pepper", "scout"], boxed: true };
const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const remoteServer = (options) => fixture.remoteServer(cleanup, options);
const fetchWith = (ca) => vi.fn(fixture.fetchWith(ca));

function computer({ origin, fetch, ...more }) {
  const { fork, ...own } = fixture.computer(cleanup);
  return { ...own, siteCopy: createSiteCopy({ servers: () => [{ id: "vps", origin }, { id: "local" }], fetch, fork, entry: WORKER, lenient: () => false, platform: "linux", store: false, ...more }) };
}

const gone = (child) => (child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((done) => child.once("exit", done)));

describe.runIf(process.platform === "linux")("copying sign-ins from this computer to a server", () => {
  it("sends the chosen site only, sealed, from a process that has ended", async () => {
    const said = [];
    for (const method of ["log", "info", "warn", "error", "debug"]) vi.spyOn(console, method).mockImplementation((...parts) => { said.push(parts.map(String).join(" ")); });
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy, printed, children, home } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    expect(copy.origin).toBe(remote.origin);

    const profiles = await copy.profiles();
    expect(profiles.value.map(({ id }) => id)).toEqual(["chrome:Default"]);
    const listed = await copy.sites("chrome:Default");
    expect(listed.value.sites.map(({ site, refused }) => [site, refused])).toEqual(expect.arrayContaining([["shop.example.com", null], ["news-site.org", null], ["google.com", "email"]]));
    expect(fetch).not.toHaveBeenCalled();

    const result = await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN });
    expect(result).toEqual({ ok: true, sites: 1, cookies: 1, skipped: 0 });
    expect(remote.written.map(({ value }) => value)).toEqual([VALUE]);
    await gone(children[0]);

    // The server learns the chosen site and nothing else about this computer.
    expect(remote.asked.map(({ path: at }) => at)).toEqual(["/api/browser-sites/copy/ticket", "/api/browser-sites/copy"]);
    expect(remote.asked[0].body).toEqual({ bot: "pepper", sites: ["shop.example.com"], seen: SEEN });
    expect(Object.keys(remote.asked[1].body).sort()).toEqual(["bot", "ciphertext", "encapsulatedKey", "ticket"]);
    for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ redirect: "error", credentials: "include", cache: "no-store" });

    const everything = [JSON.stringify([profiles, listed, result, fetch.mock.calls]), ...said, ...printed].join("\n");
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(readdirSync(home).filter((name) => name.startsWith("seira-chrome-import-"))).toEqual([]);
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "closed" });
  });

  it("reads no sign-in when the certificate is not valid", async () => {
    const remote = await remoteServer();
    const { siteCopy, children } = computer({ origin: remote.origin, fetch: fetchWith(undefined) });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const asked = vi.spyOn(children[0], "postMessage");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "certificate" });
    expect(asked.mock.calls.map(([{ ask }]) => ask)).toEqual(["check"]);
    expect(remote.asked).toEqual([]);
    await gone(children[0]);
  });

  it.each([
    ["a site that the list did not have", ["shop.example.com", "elsewhere.org"], "badSite"],
    ["a sensitive site", ["google.com"], "sensitive"],
    ["no site", [], "shape"],
  ])("tells the server nothing for %s", async (_name, sites, problem) => {
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites, seen: SEEN })).toEqual({ ok: false, problem });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[{ bot: "pepper", profile: "work" }], [{ bot: "../pepper" }], [{ team: "pepper" }], [null]])("refuses the target %j", async (target) => {
    const fetch = vi.fn();
    const copy = computer({ origin: "https://seira.example.com", fetch }).siteCopy.open("vps");
    expect(await copy.send({ target, listing: "l", sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "shape" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("binds the seal to its own record, not to what the server echoes", async () => {
    const transfers = createSiteCopyTransfers();
    let ticket, opened;
    const remote = await remoteServer({ answer: (at, req, res) => {
      void readBody(req, 4_000_000).then(async (body) => {
        if (at.endsWith("/ticket")) {
          ticket = await transfers.issue({ session: "s-owner", target: { bot: "pepper" }, origin: remote.origin, sites: ["shop.example.com"], browserSession: "b", seen: SEEN });
          return json(res, 200, { ...ticket, session: "s-owner", comparesSeen: true, origin: "https://elsewhere.org", target: { bot: "other" }, bot: "other", sites: ["elsewhere.org"] });
        }
        opened = await openSiteCopy(transfers.take(ticket.ticket, "s-owner").transfer, body.encapsulatedKey, body.ciphertext);
        json(res, 200, { imported: { sites: 1, cookies: 1 }, skipped: 0 });
      });
      return true;
    } });
    const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) }).siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toMatchObject({ ok: true });
    expect(opened.cookies.map(({ value }) => value)).toEqual([VALUE]);
  });

  it.each([[503, "unconfirmed"], [504, "unconfirmed"], [409, "unconfirmed"], [400, "refused"], [413, "refused"]])("reads a %i after the send as %s, without the server's words", async (status, problem) => {
    const remote = await remoteServer({ answer: (at, _req, res) => at === "/api/browser-sites/copy" && (json(res, status, { error: "words of the server" }), true) });
    const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) }).siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem, status });
  });

  it("gives up on a server that never answers, or answers too much", async () => {
    for (const [answer, problem] of [[() => true, "unreachable"], [(_at, _req, res) => (res.end(JSON.stringify({ ticket: "t", publicKey: "k", session: "s", comparesSeen: true, more: "x".repeat(2_000_000) })), true), "badAnswer"]]) {
      const remote = await remoteServer({ answer });
      const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca), sendTimeoutMs: 1_000 }).siteCopy.open("vps");
      const listed = await copy.sites("chrome:Default");
      expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem });
    }
  });

  it("sends nothing after the person leaves", async () => {
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy, children } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const ask = children[0].postMessage;
    children[0].postMessage = (message) => { ask(message); if (message.ask === "seal") copy.close(); };
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await gone(children[0]);

    const left = siteCopy.open("vps");
    left.close();
    expect(await left.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("ends a reader that had not started yet when the person left", async () => {
    const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
    createSiteCopy({ servers: () => [{ id: "vps", origin: "https://seira.example.com" }], fetch: vi.fn(), fork: () => child, entry: WORKER, lenient: () => false, platform: "linux", store: false }).open("vps").close();
    child.kill.mockClear();
    child.emit("spawn");
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("sends nothing while the reader is still there", async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: ({ id, ask }) => queueMicrotask(() => child.emit("message", { id, ok: true, value: ask === "seal" ? { encapsulatedKey: "k", ciphertext: "c", skipped: 0 } : undefined })) });
    const answers = [{ ticket: "t", publicKey: "k", session: "s", comparesSeen: true }, { imported: { sites: 1, cookies: 1 }, skipped: 0 }];
    const fetch = vi.fn(async () => Response.json(answers.shift()));
    const copy = createSiteCopy({ servers: () => [{ id: "vps", origin: "https://seira.example.com" }], fetch, fork: () => child, entry: WORKER, lenient: () => false, platform: "linux", store: false }).open("vps");
    const sending = copy.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"], seen: SEEN });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 50));
    expect(fetch).toHaveBeenCalledTimes(1);
    child.emit("exit");
    expect(await sending).toEqual({ ok: true, sites: 1, cookies: 1, skipped: 0 });
    expect(await copy.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  /** One send of the shop to a server that changes or answers as a test says. */
  async function sent({ seen = SEEN, change = () => {}, ...options } = {}) {
    const facts = serverFacts(), remote = await remoteServer({ facts, ...options }), fetch = fetchWith(remote.ca);
    const { siteCopy, children } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps"), listed = await copy.sites("chrome:Default"), asks = vi.spyOn(children[0], "postMessage");
    change(facts);
    const result = await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen });
    return { result, remote, asked: asks.mock.calls.map(([{ ask }]) => ask) };
  }

  it.each([
    ["bots", (facts) => { facts.bots.bots[2].browserProfile = "work"; }], ["box", (facts) => { delete facts.config.botsBoxed; }],
  ])("sends nothing that the server would refuse because of the %s, and says what changed", async (what, change) => {
    const { result, remote, asked } = await sent({ change });
    expect(result).toEqual({ ok: false, problem: "changed", status: 409, changed: [what] });
    expect(asked, "no sign-in is read").toEqual(["check"]);
    expect(remote.asked.map(({ path: at }) => at)).toEqual([TICKET]);
  });

  it.each([
    ["bots", (facts) => { facts.bots.bots[2].browserProfile = "work"; }], ["box", (facts) => { delete facts.config.botsBoxed; }],
  ])("says that the server wrote nothing when the %s changed between the ticket and the import", async (what, change) => {
    const facts = serverFacts();
    const { result, remote } = await sent({ facts, answer: (at) => { if (at === COPY) change(facts); return false; } });
    expect(result).toEqual({ ok: false, problem: "changed", status: 409, changed: [what] });
    expect(remote.written).toEqual([]);
  });

  it("reads no sign-in for an older server, which makes a ticket and compares nothing", async () => {
    const { result, remote, asked } = await sent({ answer: (at, _req, res) => at === TICKET && (json(res, 200, { ticket: "t", publicKey: "k", session: "s" }), true) });
    expect(result).toEqual({ ok: false, problem: "oldServer" });
    expect(asked).toEqual(["check"]);
    expect(remote.written).toEqual([]);
  });

  it("names something also when the server does not say what changed", async () => {
    for (const changed of [undefined, [], ["words of the server"], "bots"]) {
      const { result } = await sent({ answer: (at, _req, res) => at === TICKET && (json(res, 409, { code: "copy_changed", changed }), true) });
      expect(result).toEqual({ ok: false, problem: "changed", status: 409, changed: ["server"] });
    }
  });

  it("learns how the copy ended when its answer got lost", async () => {
    let lost = 0;
    const { result, remote } = await sent({ answer: (at, req, res) => {
      // The server takes the sign-ins, and the connection stops before its answer.
      if (at === COPY && (lost += 1) === 1) res.writeHead = () => { req.socket.destroy(); return res; };
      return false;
    } });
    expect(result).toEqual({ ok: true, sites: 1, cookies: 1, skipped: 0 });
    expect(remote.written).toHaveLength(1);
    const [, , question] = remote.asked;
    expect(question.body).toEqual({ bot: "pepper", ticket: remote.asked[1].body.ticket, ask: "result" });
  });

  it.each([401, 403, 400, 404])("still says that it does not know when the answer got lost and the question gets a %i", async (status) => {
    let tries = 0;
    const { result, remote } = await sent({ answer: (at, req, res) => {
      if (at !== COPY || (tries += 1) > 2) return false;
      // The sign-ins are written and the answer gets lost. A refusal of the question says nothing about them.
      if (tries === 1) { res.writeHead = () => { req.socket.destroy(); return res; }; return false; }
      return json(res, status, { error: "words of the server" }), true;
    } });
    expect(tries).toBe(2);
    expect(remote.written).toHaveLength(1);
    expect(result).toEqual({ ok: false, problem: "unconfirmed" });
  });

  it("knows that nothing was copied when the sign-ins never arrived, and closes the ticket for them", async () => {
    let tries = 0;
    const { result, remote } = await sent({ answer: (at, req) => at === COPY && (tries += 1) === 1 && (req.socket.destroy(), true) });
    expect(result).toEqual({ ok: false, problem: "notReceived", status: 409 });
    expect(remote.written).toEqual([]);
  });

  it("says that it does not know when the connection stops after the sign-ins were sent", async () => {
    const remote = await remoteServer({ answer: (at, req) => at === "/api/browser-sites/copy" && (req.socket.destroy(), true) });
    const { siteCopy } = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "unconfirmed" });
  });

  it("asks the server nothing when the person leaves during the check", async () => {
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy, children } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const ask = children[0].postMessage;
    children[0].postMessage = (message) => { ask(message); if (message.ask === "check") copy.close(); };
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"], seen: SEEN })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ends a reader that does not answer", async () => {
    const child = { on: vi.fn(), once: vi.fn(), postMessage: vi.fn(), kill: vi.fn() };
    const copy = createSiteCopy({ servers: () => [{ id: "vps", origin: "https://seira.example.com" }], fetch: vi.fn(), fork: () => child, entry: WORKER, lenient: () => false, platform: "linux", store: false, askTimeoutMs: 5 }).open("vps");
    expect(await copy.profiles()).toEqual({ ok: false, problem: "failed" });
    expect(child.kill).toHaveBeenCalled();
    expect(await copy.profiles()).toEqual({ ok: false, problem: "closed" });
  });
});

describe("where a copy may go", () => {
  const open = (origin, more = {}) => {
    const fork = vi.fn(() => { throw new Error("no reader may start"); }), fetch = vi.fn();
    const answer = createSiteCopy({ servers: () => [{ id: "vps", origin }], fetch, fork, entry: WORKER, lenient: () => false, platform: "linux", store: false, ...more }).open("vps");
    expect(fork).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    return answer;
  };

  it.each(["http://seira.example.com", "http://192.168.1.20:8799", "http://box.tail1234.ts.net:8799", "https://localhost:8799", "https://127.0.0.1", "https://[::1]:8799", "https://seira.example.com/path"])("refuses %s", (origin) => {
    expect(open(origin)).toEqual({ ok: false, problem: "notHttps" });
  });

  it("refuses a computer it can't read, an app that accepts bad certificates and a server that is not saved", () => {
    expect(open("https://seira.example.com", { platform: "win32" })).toEqual({ ok: false, problem: "platform" });
    expect(open("https://seira.example.com", { store: true })).toEqual({ ok: false, problem: "platform" });
    expect(open("https://seira.example.com", { lenient: () => true })).toEqual({ ok: false, problem: "certificate" });
    expect(open("https://seira.example.com", { servers: () => [] })).toEqual({ ok: false, problem: "unknownServer" });
    expect(acceptsBadCertificates({ hasSwitch: (name) => name === "ignore-certificate-errors" })).toBe(true);
    expect(acceptsBadCertificates({ hasSwitch: () => false })).toBe(false);
  });
});

describe("what a page can reach", () => {
  const folder = fileURLToPath(new URL(".", import.meta.url));
  const source = (name) => readFileSync(path.join(folder, name), "utf8");

  it("has no way to the sender: only the app's own copy window starts it, and only that window's preload names a channel of it", () => {
    const shipped = readdirSync(folder).filter((name) => /\.[cm]js$/.test(name) && !/\.(?:node-)?test\.(?:fixture\.)?mjs$/.test(name));
    const naming = (words) => shipped.filter((name) => words.test(source(name))).sort();
    expect(shipped).toContain("main.mjs");
    expect(naming(/createSiteCopy\(/)).toEqual(["site-copy-main.mjs", "site-copy-sender.mjs"]);
    expect(naming(/site-copy-sender\.mjs"/)).toEqual(["site-copy-main.mjs", "site-copy-server.mjs"]);
    expect(naming(/["'`]site-copy:/)).toEqual(["site-copy-main.mjs", "site-copy-preload.cjs"]);
    expect(naming(/site-copy-preload/)).toEqual(["site-copy-main.mjs", "site-copy-page.mjs"]);
    expect(source("preload.cjs")).not.toMatch(/site-?copy/i);
    expect(source("site-copy-sender.mjs")).not.toMatch(/ipcMain|contextBridge|webContents|from "electron"/);
  });

  it("finds no listener in the reader", () => {
    const worker = readFileSync(WORKER, "utf8") + readFileSync(path.join(path.dirname(WORKER), "browser", "site-copy-sender.ts"), "utf8");
    expect(worker).not.toMatch(/node:(?:http|https|net|http2|tls|dgram)|console\.|process\.std/);
    expect(siteCopyWorkerEntry("/app/resources")).toBe(path.join("/app/resources", "server", "site-copy-sender.worker.js"));
  });
});
