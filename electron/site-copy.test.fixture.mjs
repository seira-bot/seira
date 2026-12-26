// A self-hosted server's real receiving routes behind real TLS, and a computer with a made-up browser profile. For the
// site copy tests and scripts/verify-site-copy.mjs. No real browser profile, server or sign-in is read.
import assert from "node:assert/strict";
import { fork as forkNode } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeFakeHome, writeFakeBrowser } from "../server/browser/chrome-import/testing/fake-profile.ts";
import { json, readBody } from "../server/harness/http.ts";
import { createSiteCopyRoutes } from "../server/routes/site-copy.ts";
import { dispatchRoutes } from "../server/routes/table.ts";
import { makeTestTls, TEST_TLS_HOST } from "../server/testing/test-tls.ts";

export const WORKER = fileURLToPath(new URL("../server/site-copy-sender.worker.ts", import.meta.url));
/** Electron's private port, over the channel of a plain child process. */
const PARENT_PORT = `data:text/javascript,${encodeURIComponent(`process.parentPort = {
  on: (_event, listen) => process.on("message", (data) => listen({ data })), postMessage: (message) => process.send(message) };`)}`;
export const VALUE = "synthetic-cookie-value-c41d";
export const OTHER_VALUE = "synthetic-cookie-value-other";
/** Every word of the profile that must stay on this computer. */
export const SECRETS = [VALUE, OTHER_VALUE, "sid_name", "news_name", "mail_name"];

/** What a server of one person's own says about itself: three bots, two of them in one browser, each in a box. */
export const serverFacts = () => ({
  session: { kind: "session", id: "s-owner", own: true, environmentId: "7d9f2a1e-5b1c-4a52-9a53-0c7d6f1b2e11" },
  config: { features: { browser: true }, browserEngine: { kind: "engine", engine: "agent-browser", myChrome: false }, browserProfiles: [{ id: "work", name: "Work" }], botsBoxed: true },
  bots: { bots: [{ id: "pepper", name: "Pepper", browserProfile: "work" }, { id: "scout", name: "Scout", browserProfile: "work" }, { id: "iris", name: "Iris" }] },
});

/**
 * `facts` is read on each request, so a test can change what the server says. `answer(path, req, res)` returns true for a
 * request it takes over. `asked` holds each request's path and body. `older`: a server from before copies went into the
 * new browser.
 * @param {Array<() => unknown>} cleanup
 */
export async function remoteServer(cleanup, { answer, facts = serverFacts(), transfers, port = 0, older = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "seira-site-copy-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const tls = makeTestTls(dir);
  assert.ok(tls, "openssl makes the test certificate");
  const written = [], asked = [];
  const engine = () => facts.config.browserEngine.engine;
  const target = () => (engine() === "agent-browser" ? { binaryPath: "/engine", session: "bot-pepper", env: {}, encryptionKey: "a1".repeat(32) }
    : older ? { status: 409, error: "The new browser does not list signed-in sites yet." }
    : { session: "bot-pepper", used: () => true, remembered: async () => null, visit: () => assert.fail("`write` stands for the browser") });
  /** As readCopyServer groups them. */
  const users = ({ bot }) => {
    const { bots } = facts.bots, browser = bots.find(({ id }) => id === bot)?.browserProfile;
    return { session: "bot-pepper", engine: engine(), bots: bots.filter((other) => other.id === bot || (browser && other.browserProfile === browser)).map(({ id }) => id) };
  };
  const routes = [createSiteCopyRoutes({ target, owner: () => true, live: () => true, transfers, users, boxed: () => facts.config.botsBoxed === true,
    write: async (_to, cookies, beforeWrite) => { beforeWrite(); written.push(...cookies); return { running: false, sites: [] }; } })];
  const auth = { kind: "session", session: { id: "s-owner", label: "Computer", scopes: ["admin"] }, via: "cookie", scopes: ["admin"] };
  const olderJson = (to, status, body) => json(to, status, { ...body, copiesToNewBrowser: undefined });
  const says = { "/api/auth/session": () => facts.session, "/api/config": () => facts.config, "/api/bots": () => facts.bots };
  const server = createServer({ key: tls.key, cert: tls.cert }, async (req, res) => {
    // What the proxy that ends TLS in front of a Seira server adds.
    req.headers["x-forwarded-proto"] = "https";
    const url = new URL(req.url, "https://localhost");
    const read = async (...args) => { const body = await readBody(...args); asked.push({ path: url.pathname, body }); return body; };
    if (answer?.(url.pathname, req, res)) return;
    if (says[url.pathname]) return json(res, 200, says[url.pathname]());
    if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method, auth, json: older ? olderJson : json, readBody: read })) json(res, 404, {});
  });
  await new Promise((ready) => server.listen(port, "127.0.0.1", ready));
  cleanup.push(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));
  return { origin: `https://${TEST_TLS_HOST}:${server.address().port}`, ca: tls.cert, facts, written, asked };
}

/** fetch as the default session does it: it checks the certificate, here against `ca`. */
export const fetchWith = (ca) => (url, init) => new Promise((resolve, reject) => {
  const { hostname, port, pathname, search } = new URL(url);
  const sent = request({ host: "127.0.0.1", servername: hostname, port, path: `${pathname}${search}`, method: init.method, ca, headers: { ...init.headers, host: `${hostname}:${port}` }, signal: init.signal }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    res.on("error", reject);
  });
  sent.on("error", reject);
  sent.end(init.body);
});

/** The person's Chrome: a shop, a news site, and a mail account that no copy may take. Called again, it replaces the profile. */
export function writeProfile(home, sites = [".shop.example.com", ".news-site.org", ".google.com"], name = "Personal") {
  const chrome = path.join(home, ".config", "google-chrome");
  rmSync(chrome, { recursive: true, force: true });
  writeFakeBrowser(chrome, [{ name, cookies: sites.map((hostKey) => hostKey === ".shop.example.com" ? { hostKey, name: "sid_name", value: VALUE }
    : { hostKey, name: hostKey === ".google.com" ? "mail_name" : "news_name", value: OTHER_VALUE }) }], "Default");
}

/** A home folder with that profile, and `fork`, which runs the real reader on it. `printed` and `children`: what the reader wrote, and its processes. */
export function computer(cleanup) {
  const home = makeFakeHome();
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  writeProfile(home);
  const printed = [], children = [];
  const fork = (entry, args, options) => {
    assert.equal(options.stdio, "ignore");
    const child = forkNode(entry, args, { execArgv: ["--import", PARENT_PORT], env: { PATH: process.env.PATH, HOME: home, TMPDIR: home }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.stdout.on("data", (data) => printed.push(String(data)));
    child.stderr.on("data", (data) => printed.push(String(data)));
    child.postMessage = (message) => child.send(message);
    children.push(child);
    cleanup.push(() => child.kill("SIGKILL"));
    return child;
  };
  return { home, fork, printed, children };
}
