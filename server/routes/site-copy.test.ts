import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { siteCopyAAD, SITE_COPY_INFO, type SiteCopyBinding, type SiteCopyTarget } from "../../shared/site-copy-envelope.ts";
import { browserRestoreKey } from "../browser-engine.ts";
import { decryptBrowserState, importIntoSites, type BrowserSitesTarget, type ImportCookie } from "../browser-sites.ts";
import { ChromeImportError } from "../browser/chrome-import/errors.ts";
import { createSiteCopyTransfers } from "../browser/site-copy-transfer.ts";
import { json, readBody } from "../harness/http.ts";
import { ownServerOwner, type OwnServerFacts } from "../own-home.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createWorkspaceBackup, stageWorkspaceBackup } from "../workspace-backup.ts";
import { createBrowserSiteRoutes, type BrowserSitesRef } from "./browser-sites.ts";
import { createSiteCopyRoutes, type SiteCopyRouteDeps } from "./site-copy.ts";
import { dispatchRoutes } from "./table.ts";

const HOST = "seira.example.test";
const KEY = "a1".repeat(32);
const VALUE = "synthetic-cookie-value-5d1c";
const COPY = "/api/browser-sites/copy";
const DAY = 24 * 60 * 60;

const servers: Server[] = [];
const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const directory of directories.splice(0)) await removeTempDir(directory);
});

const suite = new CipherSuite({ kem: new DhkemP256HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const cookie = (change: Partial<ImportCookie> = {}): ImportCookie =>
  ({ name: "sid", value: VALUE, domain: ".shop.test", path: "/", expires: Math.floor(Date.now() / 1000) + DAY, httpOnly: true, secure: true, ...change });

const session = (id = "s-owner", change: Record<string, unknown> = {}, scopes = ["admin"]) =>
  ({ kind: "session", session: { id, label: "Computer", scopes, ...change }, via: "cookie", scopes }) as unknown as RequestAuth;

interface Answer { status: number; body: any; text: string; headers: Record<string, unknown> }
interface Asking { auth?: RequestAuth; headers?: Record<string, string>; method?: string }

async function serve(options: { facts?: Partial<OwnServerFacts>; write?: SiteCopyRouteDeps["write"]; target?: BrowserSitesTarget } = {}) {
  const facts: OwnServerFacts = { managed: false, shared: false, admins: [], ...options.facts };
  const written: Array<{ session: string; cookies: ImportCookie[] }> = [];
  const asked: BrowserSitesRef[] = [];
  const browser = { session: "bot-pepper" };
  const transfers = createSiteCopyTransfers();
  let auth = session();
  const target: SiteCopyRouteDeps["target"] = (which) => {
    asked.push(which);
    if ("bot" in which && which.bot === "guest-bot") return { status: 409, error: "A temporary browser saves no sign-ins." };
    return options.target ?? { binaryPath: "/engine", session: browser.session, env: {}, encryptionKey: KEY };
  };
  const routes = [createBrowserSiteRoutes({
    target,
    list: async () => ({ running: false, sites: [] }),
    signOut: async () => ({ running: false, sites: [] }),
    siteCopy: createSiteCopyRoutes({
      target,
      transfers,
      owner: (who) => ownServerOwner(facts, who),
      write: options.write ?? (async (to, cookies) => { written.push({ session: to.session, cookies }); return { running: false, sites: [{ site: "shop.test", cookies: cookies.length, storage: 0 }] }; }),
    }),
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;

  const ask = (path: string, body: unknown, asking: Asking = {}) => new Promise<Answer>((resolve, reject) => {
    auth = asking.auth ?? session();
    const sent = request({ host: "127.0.0.1", port, path, method: asking.method ?? "POST", headers: { host: HOST, "x-forwarded-proto": "https", "content-type": "application/json", ...asking.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: JSON.parse(text), text, headers: res.headers });
      });
    });
    sent.on("error", reject);
    sent.end(asking.method === "GET" ? undefined : JSON.stringify(body));
  });
  const start = async (target: SiteCopyTarget = { bot: "pepper" }, sites = ["shop.test"], asking: Asking = {}) => {
    const answer = await ask(`${COPY}/ticket`, { ...target, sites }, asking);
    expect(answer.status, answer.text).toBe(200);
    return { target, sites, ...answer.body as { ticket: string; publicKey: string; expiresAt: number; session: string } };
  };
  const seal = async (started: Awaited<ReturnType<typeof start>>, cookies: unknown, change: Partial<SiteCopyBinding> = {}) => {
    const { enc, ct } = await suite.seal(
      { recipientPublicKey: await suite.kem.deserializePublicKey(Buffer.from(started.publicKey, "base64url")), info: new TextEncoder().encode(SITE_COPY_INFO) },
      new TextEncoder().encode(JSON.stringify({ cookies })),
      siteCopyAAD({ ticket: started.ticket, session: started.session, target: started.target, origin: `https://${HOST}`, sites: started.sites, ...change }),
    );
    return { ...started.target, ticket: started.ticket, encapsulatedKey: Buffer.from(enc).toString("base64url"), ciphertext: Buffer.from(ct).toString("base64url") };
  };
  return { ask, start, seal, written, asked, browser, transfers };
}

describe("copying sealed sign-ins to a server", () => {
  it("is for admins only", () => {
    expect(requiredScope("POST", COPY)).toBe("admin");
    expect(requiredScope("POST", `${COPY}/ticket`)).toBe("admin");
  });

  it("opens the cookies, applies the receiver's rules and imports them", async () => {
    const { ask, start, seal, written, transfers } = await serve();
    const started = await start({ bot: "pepper" }, ["shop.test", "news.test"]);
    expect(started.session).toBe("s-owner");
    const now = Math.floor(Date.now() / 1000);
    const answer = await ask(COPY, await seal(started, [cookie(), cookie({ name: "long", expires: now + 400 * DAY }), cookie({ name: "old", expires: now - DAY })]));
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    expect(answer.body).toEqual({ imported: { sites: 1, cookies: 2 }, skipped: 1, running: false, sites: [{ site: "shop.test", cookies: 2, storage: 0 }] });
    expect(written).toHaveLength(1);
    expect(written[0]!.session).toBe("bot-pepper");
    expect(written[0]!.cookies.map(({ name }) => name)).toEqual(["sid", "long"]);
    expect(written[0]!.cookies[1]!.expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 30 * DAY);
    expect(transfers.size()).toBe(0);
  });

  it("refuses a replay", async () => {
    const { ask, start, seal, written } = await serve();
    const body = await seal(await start(), [cookie()]);
    expect((await ask(COPY, body)).status).toBe(200);
    expect((await ask(COPY, body)).status).toBe(409);
    expect(written).toHaveLength(1);
  });

  it("uses the ticket up when the copy fails", async () => {
    const { ask, start, seal, written, transfers } = await serve();
    const started = await start();
    const good = await seal(started, [cookie()]);
    expect((await ask(COPY, { ...good, ciphertext: good.ciphertext.slice(0, -4) })).status).toBe(400);
    expect(transfers.size()).toBe(0);
    expect((await ask(COPY, good)).status).toBe(409);
    expect(written).toEqual([]);
  });

  it("refuses an expired ticket", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { ask, start, seal, written } = await serve();
    const started = await start();
    const body = await seal(started, [cookie()]);
    vi.setSystemTime(started.expiresAt);
    expect((await ask(COPY, body)).status).toBe(409);
    expect(written).toEqual([]);
  });

  it("refuses another session, and leaves the ticket to the one that asked", async () => {
    const { ask, start, seal, written } = await serve();
    const body = await seal(await start(), [cookie()]);
    expect((await ask(COPY, body, { auth: session("s-other") })).status).toBe(409);
    expect(written).toEqual([]);
    expect((await ask(COPY, body)).status).toBe(200);
  });

  it("refuses a changed target", async () => {
    const { ask, start, seal, written, browser } = await serve();
    const other = await seal(await start(), [cookie()]);
    expect((await ask(COPY, { ...other, bot: "salt" })).status).toBe(409);
    const { bot: _bot, ...rest } = await seal(await start(), [cookie()]) as Record<string, unknown>;
    expect((await ask(COPY, { ...rest, profile: "pepper" })).status).toBe(409);
    const moved = await seal(await start(), [cookie()]);
    browser.session = "profile-work";
    expect((await ask(COPY, moved)).status).toBe(409);
    expect(written).toEqual([]);
  });

  it("refuses a seal made for another target, address, session or list of sites", async () => {
    const { ask, start, seal, written } = await serve();
    for (const change of [{ target: { bot: "salt" } }, { origin: "https://proxy.example.test" }, { session: "s-other" }, { sites: ["shop.test", "news.test"] }]) {
      expect((await ask(COPY, await seal(await start(), [cookie()], change))).status, JSON.stringify(change)).toBe(400);
    }
    const moved = await seal(await start(), [cookie()]);
    expect((await ask(COPY, moved, { headers: { host: "other.example.test" } })).status).toBe(409);
    expect(written).toEqual([]);
  });

  it("refuses a sensitive site, a site outside the list and a malformed cookie", async () => {
    const { ask, start, seal, written } = await serve();
    expect((await ask(`${COPY}/ticket`, { bot: "pepper", sites: ["google.com"] })).status).toBe(400);
    expect((await ask(`${COPY}/ticket`, { bot: "pepper", sites: [] })).status).toBe(400);
    expect((await ask(`${COPY}/ticket`, { bot: "pepper" })).status).toBe(400);
    for (const bad of [cookie({ domain: ".news.test" }), cookie({ domain: "mail.shop.test" }), { ...cookie(), expires: "soon" }]) {
      const answer = await ask(COPY, await seal(await start(), [cookie(), bad]));
      expect(answer.status).toBe(400);
      expect(answer.text).not.toContain(VALUE);
    }
    expect((await ask(COPY, await seal(await start(), "none"))).status).toBe(400);
    expect(written).toEqual([]);
  });

  it("passes on why a target has no saved sign-ins, and needs exactly one target", async () => {
    const { ask, transfers } = await serve();
    const guest = await ask(`${COPY}/ticket`, { bot: "guest-bot", sites: ["shop.test"] });
    expect(guest).toMatchObject({ status: 409, body: { error: "A temporary browser saves no sign-ins." } });
    expect((await ask(`${COPY}/ticket`, { sites: ["shop.test"] })).status).toBe(400);
    expect((await ask(`${COPY}/ticket`, { bot: "a", profile: "b", sites: ["shop.test"] })).status).toBe(400);
    expect(transfers.size()).toBe(0);
  });

  it("takes JSON only, of a limited size, and only by POST", async () => {
    const { ask } = await serve();
    expect((await ask(COPY, {}, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await ask(`${COPY}/ticket`, { bot: "pepper", sites: ["shop.test"], more: "x".repeat(17_000) })).status).toBe(413);
    expect((await ask(COPY, null, { method: "GET" })).status).toBe(404);
    expect((await ask(`${COPY}/ticket`, null, { method: "GET" })).status).toBe(404);
  });
});

describe("who may copy sign-ins to a server", () => {
  const refusedEverywhere = async (options: Parameters<typeof serve>[0], asking: Asking) => {
    const { ask, asked, written, transfers } = await serve(options);
    for (const path of [`${COPY}/ticket`, COPY]) {
      const answer = await ask(path, { bot: "pepper", sites: ["shop.test"], ticket: "any" }, asking);
      expect(answer.status, `${path} ${answer.text}`).toBe(403);
    }
    expect([asked, written, transfers.size()]).toEqual([[], [], 0]);
  };

  it("refuses loopback, with or without a session", async () => {
    await refusedEverywhere({}, { auth: { kind: "loopback", scopes: ["admin"], trust: "owner" } as unknown as RequestAuth });
    for (const host of ["localhost", "localhost:8787", "127.0.0.1:8787", "[::1]:8787"]) await refusedEverywhere({}, { headers: { host } });
  });

  it("refuses plain HTTP, also on a private network", async () => {
    for (const host of [HOST, "192.168.1.20:8787"]) await refusedEverywhere({}, { headers: { host, "x-forwarded-proto": "http" } });
  });

  it("refuses a Team Cloud and a shared server", async () => {
    await refusedEverywhere({ facts: { managed: true } }, {});
    await refusedEverywhere({ facts: { shared: true } }, {});
    await refusedEverywhere({ facts: { admins: ["one@example.test", "two@example.test"] } }, {});
  });

  it("refuses a phone, a script's token, a session made for a move and a session without admin access", async () => {
    await refusedEverywhere({}, { auth: session("s-phone", { pairedDevice: true }) });
    await refusedEverywhere({}, { headers: { "x-seira-companion": "1" } });
    await refusedEverywhere({}, { auth: session("s-script", { token: true }) });
    await refusedEverywhere({}, { auth: session("s-move", { moveIn: true }) });
    await refusedEverywhere({}, { auth: session("s-move", { moveOut: true }) });
    await refusedEverywhere({}, { auth: session("s-chat", {}, ["client"]) });
  });
});

describe("a copied cookie stays in the browser's saved state", () => {
  const filesBelow = (directory: string): string[] =>
    readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  const temporary = () => {
    const directory = mkdtempSync(join(tmpdir(), "seira-site-copy-"));
    directories.push(directory);
    return directory;
  };
  const capture = () => {
    const printed: string[] = [];
    const record = (...parts: unknown[]) => { printed.push(parts.map(String).join(" ")); };
    for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) vi.spyOn(console, method).mockImplementation(record);
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { record(chunk); return true; }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => { record(chunk); return true; }) as typeof process.stderr.write);
    return printed;
  };

  it("and not in a log, an answer, another file or a backup", async () => {
    const data = temporary();
    mkdirSync(join(data, "notes"));
    writeFileSync(join(data, "bots.json"), "[]");
    writeFileSync(join(data, "notes", "kept.md"), "kept");
    const target: BrowserSitesTarget = { binaryPath: "/engine", session: "bot-pepper", env: { HOME: data, USERPROFILE: data }, encryptionKey: KEY };
    const printed = capture();
    const { ask, start, seal } = await serve({ target, write: (_to, cookies) => importIntoSites(target, cookies, { engine: async () => null }) });
    const answer = await ask(COPY, await seal(await start(), [cookie({ name: "synthetic_cookie_name" })]));
    expect(answer.status, answer.text).toBe(200);
    for (const text of [answer.text, printed.join("\n")]) {
      expect(text).not.toContain(VALUE);
      expect(text).not.toContain("synthetic_cookie_name");
    }

    const saved = join(data, ".agent-browser", "sessions", `${browserRestoreKey("bot-pepper")}-bot-pepper.json.enc`);
    expect(decryptBrowserState(readFileSync(saved), KEY)).toContain(VALUE);
    for (const path of filesBelow(data)) expect(readFileSync(path).includes(VALUE), path).toBe(false);

    const backup = await createWorkspaceBackup(data, { password: "synthetic backup password" });
    const restored = temporary();
    const { id } = await stageWorkspaceBackup(restored, backup.path, { password: "synthetic backup password" });
    const staged = filesBelow(join(restored, ".backups", id, "staged"));
    expect(staged.some((path) => path.endsWith("kept.md"))).toBe(true);
    for (const path of staged) {
      expect(path).not.toContain(".agent-browser");
      expect(readFileSync(path).includes(VALUE), path).toBe(false);
    }
  });

  it("and not in the error of a failed import", async () => {
    const printed = capture();
    const failing = await serve({ write: async (_target, cookies) => { throw new Error(`could not set ${cookies[0]!.value}`); } });
    const failed = await failing.ask(COPY, await failing.seal(await failing.start(), [cookie()]));
    expect(failed.status).toBe(503);
    expect(failed.text).not.toContain(VALUE);
    expect(printed.join("\n")).not.toContain(VALUE);

    const known = await serve({ write: async () => { throw new ChromeImportError(503, "The running browser has no page open. Close it and try again."); } });
    expect(await known.ask(COPY, await known.seal(await known.start(), [cookie()]))).toMatchObject({ status: 503, body: { error: "The running browser has no page open. Close it and try again." } });
  });
});
