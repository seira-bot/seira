import { fork as forkNode } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSiteCopyTransfers, openSiteCopy } from "../server/browser/site-copy-transfer.ts";
import { makeFakeHome, writeFakeBrowser } from "../server/browser/chrome-import/testing/fake-profile.ts";
import { json, readBody } from "../server/harness/http.ts";
import { createSiteCopyRoutes } from "../server/routes/site-copy.ts";
import { dispatchRoutes } from "../server/routes/table.ts";
import { makeTestTls, TEST_TLS_HOST } from "../server/testing/test-tls.ts";
import { acceptsBadCertificates, createSiteCopy, siteCopyWorkerEntry } from "./site-copy-sender.mjs";

const WORKER = fileURLToPath(new URL("../server/site-copy-sender.worker.ts", import.meta.url));
/** Electron's private port, over the channel of a plain child process. */
const PARENT_PORT = `data:text/javascript,${encodeURIComponent(`process.parentPort = {
  on: (_event, listen) => process.on("message", (data) => listen({ data })), postMessage: (message) => process.send(message) };`)}`;
const VALUE = "synthetic-cookie-value-c41d";
const OTHER_VALUE = "synthetic-cookie-value-other";

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const tlsDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "seira-site-copy-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };

/** The receiving server's real routes behind real TLS, with a certificate that only `ca` vouches for. */
async function remoteServer({ answer } = {}) {
  const tls = makeTestTls(tlsDir());
  const written = [], asked = [];
  const target = () => ({ binaryPath: "/engine", session: "bot-pepper", env: {}, encryptionKey: "a1".repeat(32) });
  const routes = [createSiteCopyRoutes({ target, owner: () => true, write: async (_to, cookies) => { written.push(...cookies); return { running: false, sites: [] }; } })];
  const auth = { kind: "session", session: { id: "s-owner", label: "Computer", scopes: ["admin"] }, via: "cookie", scopes: ["admin"] };
  const server = createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    // What the proxy that ends TLS in front of a Seira server adds.
    req.headers["x-forwarded-proto"] = "https";
    const url = new URL(req.url, "https://localhost");
    const read = async (...args) => { const body = await readBody(...args); asked.push({ path: url.pathname, body }); return body; };
    if (answer?.(url.pathname, req, res)) return;
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method, auth, json, readBody: read })) json(res, 404, {});
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return { origin: `https://${TEST_TLS_HOST}:${server.address().port}`, ca: tls.cert, written, asked };
}

/** fetch as the default session does it: it checks the certificate, here against `ca`. */
const fetchWith = (ca) => vi.fn((url, init) => new Promise((resolve, reject) => {
  const { hostname, port, pathname } = new URL(url);
  const sent = request({ host: "127.0.0.1", servername: hostname, port, path: pathname, method: init.method, ca, headers: { ...init.headers, host: `${hostname}:${port}` }, signal: init.signal }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    res.on("error", reject);
  });
  sent.on("error", reject);
  sent.end(init.body);
}));

function computer({ origin, fetch, ...more }) {
  const home = makeFakeHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeFakeBrowser(path.join(home, ".config", "google-chrome"), [{ cookies: [
    { hostKey: ".shop.example.com", name: "sid_name", value: VALUE },
    { hostKey: ".news-site.org", name: "news_name", value: OTHER_VALUE },
    { hostKey: ".google.com", name: "mail_name", value: OTHER_VALUE },
  ] }]);
  const printed = [], children = [];
  const fork = (entry, args, options) => {
    expect(options.stdio).toBe("ignore");
    const child = forkNode(entry, args, { execArgv: ["--import", PARENT_PORT], env: { PATH: process.env.PATH, HOME: home, TMPDIR: home }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.stdout.on("data", (data) => printed.push(String(data)));
    child.stderr.on("data", (data) => printed.push(String(data)));
    child.postMessage = (message) => child.send(message);
    children.push(child);
    cleanup.push(() => child.kill("SIGKILL"));
    return child;
  };
  const siteCopy = createSiteCopy({ servers: () => [{ id: "vps", origin }, { id: "local" }], fetch, fork, entry: WORKER, lenient: () => false, platform: "linux", store: false, ...more });
  return { siteCopy, printed, children, home };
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

    const result = await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] });
    expect(result).toEqual({ ok: true, sites: 1, cookies: 1, skipped: 0 });
    expect(remote.written.map(({ value }) => value)).toEqual([VALUE]);
    await gone(children[0]);

    // The server learns the chosen site and nothing else about this computer.
    expect(remote.asked.map(({ path: at }) => at)).toEqual(["/api/browser-sites/copy/ticket", "/api/browser-sites/copy"]);
    expect(remote.asked[0].body).toEqual({ bot: "pepper", sites: ["shop.example.com"] });
    expect(Object.keys(remote.asked[1].body).sort()).toEqual(["bot", "ciphertext", "encapsulatedKey", "ticket"]);
    for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ redirect: "error", credentials: "include", cache: "no-store" });

    const everything = [JSON.stringify([profiles, listed, result, fetch.mock.calls]), ...said, ...printed].join("\n");
    for (const secret of [VALUE, OTHER_VALUE, "sid_name", "news_name", "mail_name"]) expect(everything).not.toContain(secret);
    expect(readdirSync(home).filter((name) => name.startsWith("seira-chrome-import-"))).toEqual([]);
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "closed" });
  });

  it("reads no sign-in when the certificate is not valid", async () => {
    const remote = await remoteServer();
    const { siteCopy, children } = computer({ origin: remote.origin, fetch: fetchWith(undefined) });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const asked = vi.spyOn(children[0], "postMessage");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "certificate" });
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
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites })).toEqual({ ok: false, problem });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([[{ bot: "pepper", profile: "work" }], [{ bot: "../pepper" }], [{ team: "pepper" }], [null]])("refuses the target %j", async (target) => {
    const fetch = vi.fn();
    const copy = computer({ origin: "https://seira.example.com", fetch }).siteCopy.open("vps");
    expect(await copy.send({ target, listing: "l", sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "shape" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("binds the seal to its own record, not to what the server echoes", async () => {
    const transfers = createSiteCopyTransfers();
    let ticket, opened;
    const remote = await remoteServer({ answer: (at, req, res) => {
      void readBody(req, 4_000_000).then(async (body) => {
        if (at.endsWith("/ticket")) {
          ticket = await transfers.issue({ session: "s-owner", target: { bot: "pepper" }, origin: remote.origin, sites: ["shop.example.com"], browserSession: "b" });
          return json(res, 200, { ...ticket, session: "s-owner", origin: "https://elsewhere.org", target: { bot: "other" }, bot: "other", sites: ["elsewhere.org"] });
        }
        opened = await openSiteCopy(transfers.take(ticket.ticket, "s-owner"), body.encapsulatedKey, body.ciphertext);
        json(res, 200, { imported: { sites: 1, cookies: 1 }, skipped: 0 });
      });
      return true;
    } });
    const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) }).siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toMatchObject({ ok: true });
    expect(opened.cookies.map(({ value }) => value)).toEqual([VALUE]);
  });

  it.each([[503, "unconfirmed"], [504, "unconfirmed"], [409, "unconfirmed"], [400, "refused"], [413, "refused"]])("reads a %i after the send as %s, without the server's words", async (status, problem) => {
    const remote = await remoteServer({ answer: (at, _req, res) => at === "/api/browser-sites/copy" && (json(res, status, { error: "words of the server" }), true) });
    const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) }).siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem, status });
  });

  it("gives up on a server that never answers, or answers too much", async () => {
    for (const [answer, problem] of [[() => true, "unreachable"], [(_at, _req, res) => (res.end(JSON.stringify({ ticket: "t", publicKey: "k", session: "s", more: "x".repeat(2_000_000) })), true), "badAnswer"]]) {
      const remote = await remoteServer({ answer });
      const copy = computer({ origin: remote.origin, fetch: fetchWith(remote.ca), sendTimeoutMs: 1_000 }).siteCopy.open("vps");
      const listed = await copy.sites("chrome:Default");
      expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem });
    }
  });

  it("sends nothing after the person leaves", async () => {
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy, children } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const ask = children[0].postMessage;
    children[0].postMessage = (message) => { ask(message); if (message.ask === "seal") copy.close(); };
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await gone(children[0]);

    const left = siteCopy.open("vps");
    left.close();
    expect(await left.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "closed" });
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
    const answers = [{ ticket: "t", publicKey: "k", session: "s" }, { imported: { sites: 1, cookies: 1 }, skipped: 0 }];
    const fetch = vi.fn(async () => Response.json(answers.shift()));
    const copy = createSiteCopy({ servers: () => [{ id: "vps", origin: "https://seira.example.com" }], fetch, fork: () => child, entry: WORKER, lenient: () => false, platform: "linux", store: false }).open("vps");
    const sending = copy.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"] });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 50));
    expect(fetch).toHaveBeenCalledTimes(1);
    child.emit("exit");
    expect(await sending).toEqual({ ok: true, sites: 1, cookies: 1, skipped: 0 });
    expect(await copy.send({ target: { bot: "pepper" }, listing: "l", sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "closed" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("says that it does not know when the connection stops after the sign-ins were sent", async () => {
    const remote = await remoteServer({ answer: (at, req) => at === "/api/browser-sites/copy" && (req.socket.destroy(), true) });
    const { siteCopy } = computer({ origin: remote.origin, fetch: fetchWith(remote.ca) });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "unconfirmed" });
  });

  it("asks the server nothing when the person leaves during the check", async () => {
    const remote = await remoteServer(), fetch = fetchWith(remote.ca);
    const { siteCopy, children } = computer({ origin: remote.origin, fetch });
    const copy = siteCopy.open("vps");
    const listed = await copy.sites("chrome:Default");
    const ask = children[0].postMessage;
    children[0].postMessage = (message) => { ask(message); if (message.ask === "check") copy.close(); };
    expect(await copy.send({ target: { bot: "pepper" }, listing: listed.value.listing, sites: ["shop.example.com"] })).toEqual({ ok: false, problem: "closed" });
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

  it("has no way to the sender: no preload function and no ipc channel names it", () => {
    const shipped = readdirSync(folder).filter((name) => /\.[cm]js$/.test(name) && !/\.(?:node-)?test\.mjs$/.test(name) && name !== "site-copy-sender.mjs");
    expect(shipped).toContain("preload.cjs");
    expect(shipped).toContain("main.mjs");
    expect(shipped.filter((name) => /site-?copy/i.test(source(name)))).toEqual([]);
    expect(source("site-copy-sender.mjs")).not.toMatch(/ipcMain|contextBridge|webContents|from "electron"/);
  });

  it("finds no listener in the reader", () => {
    const worker = readFileSync(WORKER, "utf8") + readFileSync(path.join(path.dirname(WORKER), "browser", "site-copy-sender.ts"), "utf8");
    expect(worker).not.toMatch(/node:(?:http|https|net|http2|tls|dgram)|console\.|process\.std/);
    expect(siteCopyWorkerEntry("/app/resources")).toBe(path.join("/app/resources", "server", "site-copy-sender.worker.js"));
  });
});
