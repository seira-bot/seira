import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PAGE_MAX_BYTES, PAGE_MAX_FILES, type PublishedPageCard } from "../../shared/published-page.ts";
import { createPagesInternalRoutes } from "../routes/published-pages.ts";
import { createEstateTarget, type EstateTargetChoice } from "./estate-target.ts";
import { createPagePublisher } from "./publisher.ts";
import { createOwnEstates, MAX_OWN_ESTATES, ownEstatesAddress } from "./own-estates.ts";
import { createPublishedPages } from "./service.ts";
import { PublishedPagesStore } from "./store.ts";

const DOMAIN = "https://seira.example.test", TAILNET = "https://box.tail1234.ts.net";
/** The peer a proxy on this machine names: Caddy, or `tailscale serve`. */
const PEER = { [DOMAIN]: "203.0.113.9", [TAILNET]: "100.64.0.9" } as Record<string, string>;
const MODES = [["the person's own domain", DOMAIN, "link"], ["the tailnet", TAILNET, "tailnet"]] as const;

let dir: string;
const servers: Server[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-own-estates-")); });
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true, force: true });
});

async function setup(origin: string | null, shared: () => boolean = () => false, target?: EstateTargetChoice) {
  const work = join(dir, "work"), dataDir = join(dir, "data");
  mkdirSync(work, { recursive: true });
  const cards: Array<{ text: string; card: PublishedPageCard }> = [];
  const pages = createPublishedPages({ dataDir, cloudHome: null, selfHosted: true, ownAddress: origin ? ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: origin }) : null, ...(target ? { target } : {}), shared, patch: () => {},
    fetch: async () => { throw new Error("nothing may leave this server"); } });
  const server = createServer((req, res) => {
    if (!pages.serve(req, res, new URL(req.url!, "http://x").pathname)) { res.writeHead(200, { "content-type": "text/html" }); res.end("the app"); }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  /** The answer as sent, with the raw path: fetch would tidy `..` away. */
  const get = (path: string, options: { method?: string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const call = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: { host: new URL(origin ?? DOMAIN).host, "x-forwarded-for": PEER[origin ?? DOMAIN]!, ...options.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => { const { date: _date, ...headers } = res.headers; resolve({ status: res.statusCode!, headers, body: Buffer.concat(chunks).toString() }); });
    });
    call.on("error", reject);
    call.end();
  });
  const folder = (name: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) { mkdirSync(join(work, name, path, ".."), { recursive: true }); writeFileSync(join(work, name, path), text); }
    return join(work, name);
  };
  const publish = async (path: string, more: { pageId?: string; live?: boolean } = {}) => {
    const outcome = await pages.publisher.publish({ botId: "bot-1", threadId: "t", path, title: "Bake sale", roots: [work], post: (text, card) => { cards.push({ text, card }); return "m1"; }, ...more });
    return { ...outcome, id: outcome.card?.pageId ?? "" };
  };
  return { pages, work, dataDir, cards, get, folder, publish };
}

describe.each(MODES)("an Estate served by this server on %s", (_name, origin, audience) => {
  it("opens at an unguessable link, sandboxed without allow-same-origin on every answer", async () => {
    const f = await setup(origin);
    f.folder("site", { "index.html": "<h1>Hi</h1>", "img/logo.svg": "<svg/>", "data.xml": "<x/>", "notes.json": "{}", "app.js": "1" });
    const { id, text, status } = await f.publish("site");
    expect(status).toBe(200);
    expect(id).toMatch(/^[0-9a-f]{40}$/);
    expect(text).toContain(`${origin}/e/${id}/`);
    expect(text).toContain(audience === "tailnet" ? "Anyone on your tailnet who has the link can open it" : "Anyone with the link can open it");
    expect(text).toContain("can't fetch its own data files");
    expect(text).not.toContain("This account now has");
    expect(f.cards[0]!.text).toContain(audience === "tailnet" ? "Anyone on your tailnet" : "Anyone with the link");
    expect(f.pages.store.get(id)?.audience).toBe(audience);

    const page = await f.get(`/e/${id}/`);
    expect(page).toMatchObject({ status: 200, body: "<h1>Hi</h1>", headers: { "content-type": "text/html; charset=utf-8" } });
    expect(page.headers["content-security-policy"]).toContain(`script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${origin}/e/${id}/;`);
    expect((await f.get(`/e/${id}/img/logo.svg`)).headers["content-type"]).toBe("image/svg+xml");
    const answers = await Promise.all([`/e/${id}/`, `/e/${id}`, `/e/${id}/index.html`, `/e/${id}/img/logo.svg`, `/e/${id}/app.js`, `/e/${id}/data.xml`, `/e/${id}/none.html`, `/e/${"0".repeat(40)}/`, "/e/", "/e", "/e/x", "/e/%zz/"]
      .flatMap((path) => ["GET", "HEAD", "POST", "PUT", "OPTIONS"].map(async (method) => [`${method} ${path}`, await f.get(path, { method })] as const)));
    for (const [what, { headers, status: code }] of answers) {
      expect(headers["content-security-policy"], what).toMatch(/^sandbox(?: allow-scripts allow-forms)?; .*frame-ancestors 'none'$/);
      expect(headers["content-security-policy"], what).not.toContain("allow-same-origin");
      expect(headers, what).toMatchObject({ "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-frame-options": "DENY" });
      for (const never of ["access-control-allow-origin", "set-cookie", "service-worker-allowed", "etag", "last-modified"]) expect(headers, what).not.toHaveProperty(never);
      if (!/^(?:GET|HEAD) /.test(what)) expect(code, what).toBe(405);
    }
    expect(await f.get(`/e/${id}`)).toMatchObject({ status: 302, headers: { location: `/e/${id}/` } });
    expect(await f.get(`/e/${id}/`, { method: "HEAD" })).toEqual({ ...page, body: "" });
    // A script asked for as a service worker is not there, whatever the page's origin.
    expect((await f.get(`/e/${id}/app.js`, { headers: { "service-worker": "script" } })).status).toBe(404);
  });

  it("answers a taken-down Estate exactly like one that never existed", async () => {
    const f = await setup(origin);
    const site = f.folder("site", { "index.html": "secret plan", "a.js": "1" });
    const { id } = await f.publish(site);
    expect((await f.pages.publisher.unpublish({ pageId: id })).status).toBe(200);
    expect(readdirSync(join(f.dataDir, "estates"))).toEqual([]);
    for (const rest of ["", "/", "/index.html", "/a.js", "/none", "/%2e%2e/"]) {
      for (const method of ["GET", "HEAD", "POST", "OPTIONS"]) {
        expect(await f.get(`/e/${id}${rest}`, { method }), `${method} ${rest}`).toEqual(await f.get(`/e/${"f".repeat(40)}${rest}`, { method }));
      }
    }
    expect((await f.get(`/e/${id}/`)).status).toBe(404);
    expect((await f.publish(site)).id).not.toBe(id);
  });

  it("serves only what was published: no path leaves the Estate, and no link in the folder is followed out of it", async () => {
    const f = await setup(origin);
    writeFileSync(join(dir, "outside.txt"), "outside");
    const site = f.folder("site", { "index.html": "a" });
    symlinkSync(join(dir, "outside.txt"), join(site, "linked.txt"));
    const { id } = await f.publish(site), other = await f.publish(f.folder("other", { "index.html": "b" }));
    for (const path of ["linked.txt", "../published-pages.json", "..%2f..%2fpublished-pages.json", `..%2f${other.id}.estate`, "%2e%2e/%2e%2e/config.json", "..%5cconfig.json", "index.html%00.txt", "__proto__", "constructor", "/index.html", "index.html/", "%zz"]) {
      const answer = await f.get(`/e/${id}/${path}`);
      expect(answer.body, path).not.toMatch(/outside|"pages"/);
      // Two steps up leave /e/ before this route is asked, as in a browser.
      if (answer.body !== "the app") expect(answer.status, path).toBe(404);
    }
    // Changed on disk after it was published: still the published bytes.
    writeFileSync(join(site, "index.html"), "changed");
    expect((await f.get(`/e/${id}/`)).body).toBe("a");
    expect((await f.publish(site)).id).toBe(id);
    expect((await f.get(`/e/${id}/`)).body).toBe("changed");
  });

  it("answers only at the address it was published for", async () => {
    const f = await setup(origin);
    const { id } = await f.publish(f.folder("site", { "index.html": "a" }));
    for (const host of ["127.0.0.1:8799", "localhost", "evil.example", `${new URL(origin).host}:8443`]) expect((await f.get(`/e/${id}/`, { headers: { host } })).status, host).toBe(404);
    const elsewhere = await setup(origin === DOMAIN ? TAILNET : DOMAIN);
    expect((await elsewhere.get(`/e/${id}/`)).status).toBe(404);
    expect(elsewhere.pages.online(elsewhere.pages.store.get(id)!)).toBe(false);
  });
});

it("serves a tailnet Estate to no peer off the tailnet, and never through Tailscale Funnel", async () => {
  const f = await setup(TAILNET);
  const { id } = await f.publish(f.folder("site", { "index.html": "a" }));
  const status = async (headers: Record<string, string>) => (await f.get(`/e/${id}/`, { headers })).status;
  expect(await status({ "x-forwarded-for": "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240" })).toBe(200);
  expect(await status({ "x-forwarded-for": "203.0.113.9" })).toBe(404);
  expect(await status({ "x-forwarded-for": "100.64.0.9, 203.0.113.9" })).toBe(404);
  expect(await status({ "x-forwarded-for": "" })).toBe(404);
  expect(await status({ "tailscale-funnel-request": "?1" })).toBe(404);
});

it("serves and publishes nothing while it is off, and can still take down what it holds", async () => {
  const on = await setup(DOMAIN);
  const { id } = await on.publish(on.folder("site", { "index.html": "a" }));
  const off = await setup(null);
  expect((await off.get(`/e/${id}/`)).body).toBe("the app");
  const refused = await off.publish("site");
  expect(refused).toMatchObject({ status: 503, text: expect.stringContaining("--estates") });
  expect(off.pages.online(off.pages.store.get(id)!)).toBe(false);
  expect((await off.pages.publisher.unpublish({ pageId: id })).status).toBe(200);
  expect(readdirSync(join(off.dataDir, "estates"))).toEqual([]);
});

it("never opens a live tailnet page on a public domain by itself, only when a person publishes it again", async () => {
  const tailnet = await setup(TAILNET);
  const site = tailnet.folder("site", { "index.html": "first" });
  const { id, text } = await tailnet.publish(site, { live: true });
  expect(text).toContain("open copies show it after a reload");
  const domain = await setup(DOMAIN);
  writeFileSync(join(site, "index.html"), "second");
  expect(await domain.pages.publisher.refreshLive(Date.now() + 120_000)).toBe(0);
  expect(domain.pages.store.get(id)).toMatchObject({ audience: "tailnet", live: true });
  expect((await domain.get(`/e/${id}/`)).status).toBe(404);
  const again = await domain.publish(site);
  expect(again.text).toContain("Anyone with the link can open it");
  expect((await domain.get(`/e/${id}/`)).body).toContain("second");
});

it("holds a bounded number of Estates, and leaves a page at a Seira link to the hosted service", async () => {
  const f = await setup(DOMAIN);
  const hosted = "h".repeat(26);
  f.pages.store.published({ pageId: hosted, url: `https://${hosted}.pages.example/`, title: "Old", botId: "bot-1", source: "/elsewhere", card: null });
  expect(await f.pages.publisher.unpublish({ pageId: hosted })).toMatchObject({ status: 409, text: expect.stringContaining("where it was published") });
  expect(f.pages.store.get(hosted)).not.toBeNull();
  for (let n = 0; n < MAX_OWN_ESTATES; n++) f.pages.store.published({ pageId: `held${String(n).padStart(20, "0")}`, url: "https://x.test/", title: "x", botId: "bot-1", source: `/s/${n}`, card: null, audience: "link" });
  expect(await f.publish(f.folder("site", { "index.html": "a" }))).toMatchObject({ status: 400, text: expect.stringContaining("Take one down first") });
});

it("gives an Estate whose file is gone a new link, also while it holds the most it can", async () => {
  const f = await setup(DOMAIN), site = f.folder("site", { "index.html": "a" }), { id } = await f.publish(site);
  rmSync(join(f.dataDir, "estates", `${id}.estate`));
  for (let n = 1; n < MAX_OWN_ESTATES; n++) f.pages.store.published({ pageId: `held${String(n).padStart(20, "0")}`, url: "https://x.test/", title: "x", botId: "bot-1", source: `/s/${n}`, card: null, audience: "link" });
  const again = await f.publish(site);
  expect(again.status).toBe(200);
  expect(again.id).not.toBe(id);
  expect(f.pages.store.get(id)).toBeNull();
  expect(f.pages.store.list()).toHaveLength(MAX_OWN_ESTATES);
});

it("reads its address strictly, and is off for anything else", () => {
  const read = (value?: string) => ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: value });
  expect(read("https://seira.example.test/")).toEqual({ origin: "https://seira.example.test", audience: "link" });
  expect(read("https://box.tail1234.ts.net:8443")).toEqual({ origin: "https://box.tail1234.ts.net:8443", audience: "tailnet" });
  expect(read("http://box.tail1234.ts.net:8799")).toEqual({ origin: "http://box.tail1234.ts.net:8799", audience: "tailnet" });
  for (const bad of [undefined, "", "1", "http://seira.example.test", "https://user@seira.example.test", "https://seira.example.test/x", "https://seira.example.test/?a", "https://127.0.0.1", "http://localhost:8799", "ftp://box.tail1234.ts.net"]) expect(read(bad), bad).toBeNull();
});

it("lets no refused turn publish or take down, and reads no file for it", async () => {
  const f = await setup(DOMAIN);
  f.folder("site", { "index.html": "a" });
  const answers: Array<[number, unknown]> = [];
  for (const path of ["publish", "unpublish"]) {
    await createPagesInternalRoutes(f.pages.publisher)({ method: "POST", path: `/api/internal/pages/${path}`, res: {} as never, json: ((_res: unknown, status: number, body: unknown) => { answers.push([status, body]); }) as never,
      botId: "bot-1", threadId: "t", readBody: async () => ({ path: "site", title: "x" }), requireActive: () => {}, signal: new AbortController().signal,
      folders: async () => { throw new Error("no folder is read"); }, post: () => null, refusal: () => "Only an admin." });
  }
  expect(answers).toEqual([[403, { error: "Only an admin." }], [403, { error: "Only an admin." }]]);
  expect(f.pages.store.list()).toEqual([]);
});

it("is never live while other people sign in: a publish that asks for it still publishes, once, and says why", async () => {
  const f = await setup(DOMAIN, () => true);
  const site = f.folder("site", { "index.html": "first" });
  const { id, status, text } = await f.publish(site, { live: true });
  expect(status).toBe(200);
  expect(text).toContain("It is not live, and does not update by itself: other people sign in to this server");
  expect(text).not.toContain("published again by itself");
  expect(f.pages.store.get(id)).not.toHaveProperty("live");
  writeFileSync(join(site, "index.html"), "second");
  expect(await f.pages.publisher.refreshLive(Date.now() + 120_000)).toBe(0);
  expect((await f.get(`/e/${id}/`)).body).toBe("first");
  expect((await f.publish(site)).text).not.toContain("live");
});

it("stops refreshing a live Estate as soon as other people can sign in, and for good", async () => {
  let shared = false;
  const f = await setup(DOMAIN, () => shared);
  const site = f.folder("site", { "index.html": "first" });
  const { id } = await f.publish(site, { live: true });
  writeFileSync(join(site, "index.html"), "second");
  expect(await f.pages.publisher.refreshLive(Date.now() + 120_000)).toBe(1);
  writeFileSync(join(site, "index.html"), "a member wrote this");
  shared = true;
  expect(await f.pages.publisher.refreshLive(Date.now() + 240_000)).toBe(0);
  shared = false;
  expect(await f.pages.publisher.refreshLive(Date.now() + 360_000)).toBe(0);
  expect((await f.get(`/e/${id}/`)).body).toBe("second");
});

it("sends nothing when the first person is added while a refresh reads the folder", async () => {
  let asked = 0;
  const f = await setup(DOMAIN, () => asked > 0 && asked++ > 1);
  const site = f.folder("site", { "index.html": "first" });
  const { id } = await f.publish(site, { live: true });
  writeFileSync(join(site, "index.html"), "second");
  asked = 1; // The refresh's first look says no, the one before it publishes says yes.
  expect(await f.pages.publisher.refreshLive(Date.now() + 120_000)).toBe(0);
  expect(asked).toBeGreaterThan(2);
  expect((await f.get(`/e/${id}/`)).body).toBe("first");
});

it("gives a folder published at a Seira link before the move a new Estate, updates that one, and keeps the old page listed", async () => {
  const f = await setup(DOMAIN);
  const site = f.folder("site", { "index.html": "one" }), old = "h".repeat(26), oldUrl = `https://${old}.pages.example/`;
  f.pages.store.published({ pageId: old, url: oldUrl, title: "Old", botId: "bot-1", source: site, card: null, live: true });
  const first = await f.publish(site);
  expect(first).toMatchObject({ status: 200, text: expect.stringContaining(oldUrl) });
  expect(first.id).toMatch(/^[0-9a-f]{40}$/);
  expect(f.pages.store.get(old)).toMatchObject({ url: oldUrl });
  writeFileSync(join(site, "index.html"), "two");
  // By its folder, and by the old page's id, as its old card's Share asks.
  expect(await f.publish(site)).toMatchObject({ id: first.id, text: expect.stringContaining("Updated") });
  expect(await f.publish(site, { pageId: old })).toMatchObject({ id: first.id });
  expect((await f.get(`/e/${first.id}/`)).body).toBe("two");
  expect(f.pages.store.list()).toHaveLength(2);
  // A live page there makes no Estate by itself.
  expect(await f.pages.publisher.refreshLive(Date.now() + 120_000)).toBe(0);
  expect(f.pages.store.list()).toHaveLength(2);

  const elsewhere = { status: 409, reason: "elsewhere", text: expect.stringContaining("where it was published") };
  expect(await f.pages.publisher.unpublish({ pageId: old })).toMatchObject(elsewhere);
  expect(await f.pages.publisher.unpublish({ pageId: "k".repeat(26) })).toMatchObject(elsewhere);
  // The folder's own Estate goes first; what is left is the page this server can't reach.
  const byFolder = { path: site, botId: "bot-1", roots: [f.work] };
  expect((await f.pages.publisher.unpublish(byFolder)).status).toBe(200);
  expect(f.pages.store.get(first.id)).toBeNull();
  expect(await f.pages.publisher.unpublish(byFolder)).toMatchObject(elsewhere);
  expect(f.pages.store.get(old)).not.toBeNull();
});

it("deletes leftover Estate files at start, only its own kind, and none when the list can't be read whole", async () => {
  const f = await setup(DOMAIN), estates = join(f.dataDir, "estates"), list = join(f.dataDir, "published-pages.json");
  const { id } = await f.publish(f.folder("site", { "index.html": "a" }));
  const hosted = "c".repeat(40), orphan = `${"a".repeat(40)}.estate`, others = ["notes.txt", "short.estate", `${"b".repeat(40)}.estate.bak`, `x${"b".repeat(40)}.estate`];
  f.pages.store.published({ pageId: hosted, url: "https://x.test/", title: "x", botId: "bot-1", source: "/s", card: null });
  for (const name of [orphan, `${hosted}.estate`, ...others]) writeFileSync(join(estates, name), "x");
  const all = readdirSync(estates).sort(), good = readFileSync(list, "utf8");
  for (const bad of ["{", '{"version":2,"pages":[]}', '{"version":1}', good.replace(/"pageId":"[0-9a-f]{40}"/, '"pageId":7')]) {
    writeFileSync(list, bad);
    await setup(DOMAIN);
    expect(readdirSync(estates).sort(), bad.slice(0, 30)).toEqual(all);
  }
  writeFileSync(list, good);
  const again = await setup(DOMAIN);
  expect(readdirSync(estates).sort()).toEqual([`${id}.estate`, ...others].sort());
  expect((await again.get(`/e/${id}/`)).body).toBe("a");
});

describe("what the server's own store refuses", () => {
  const file = (path: string, bytes = 1) => ({ path, data: Buffer.alloc(bytes) });
  function open() {
    const store = new PublishedPagesStore(join(dir, "published-pages.json")), estates = join(dir, "estates");
    const { client } = createOwnEstates({ dir: estates, address: ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: DOMAIN }), records: store });
    const uploads: string[] = [];
    const publish = (files: ReturnType<typeof file>[], more: { pageId?: string; access?: "invited" } = {}, call = {}) =>
      client.publish({ title: "x", files, ...more, beforeUpload: (page) => { uploads.push(page.pageId); } }, call);
    return { store, estates, client, uploads, publish };
  }

  it("too many files, too many bytes, too long names, and an audience it can't keep to", async () => {
    const f = open();
    const many = (count: number, name = "") => Array.from({ length: count }, (_, n) => file(`${name}${n}.html`));
    expect(await f.publish(many(PAGE_MAX_FILES + 1))).toMatchObject({ ok: false, reason: "refused", message: expect.stringContaining(`at most ${PAGE_MAX_FILES} files`) });
    expect(await f.publish([file("index.html", PAGE_MAX_BYTES), file("a.js")])).toMatchObject({ ok: false, reason: "refused", message: expect.stringContaining("bytes") });
    expect(await f.publish(many(PAGE_MAX_FILES, "n".repeat(2_000)))).toMatchObject({ ok: false, reason: "refused", message: expect.stringContaining("names are too long") });
    expect(await f.publish([file("index.html")], { access: "invited" })).toMatchObject({ ok: false, reason: "refused", message: expect.stringContaining("nothing was published") });
    expect(f.uploads).toEqual([]);
    expect(existsSync(f.estates)).toBe(false);
    expect(await f.publish(many(PAGE_MAX_FILES))).toMatchObject({ ok: true });
  });

  it("an update of a page it doesn't hold: no record, or no file", async () => {
    const f = open(), pageId = "a".repeat(40);
    mkdirSync(f.estates);
    writeFileSync(join(f.estates, `${pageId}.estate`), "x");
    expect(await f.publish([file("index.html")], { pageId })).toMatchObject({ ok: false, reason: "gone" });
    rmSync(join(f.estates, `${pageId}.estate`));
    f.store.published({ pageId, url: `${DOMAIN}/e/${pageId}/`, title: "x", botId: "b", source: "/s", card: null, audience: "link" });
    expect(await f.publish([file("index.html")], { pageId })).toMatchObject({ ok: false, reason: "gone" });
    expect(f.uploads).toEqual([]);
  });

  it("a publish whose turn has ended or whose request is gone", async () => {
    const f = open();
    await expect(f.publish([file("index.html")], {}, { assertActive: () => { throw new Error("the turn ended"); } })).rejects.toThrow("the turn ended");
    expect(await f.publish([file("index.html")], {}, { signal: AbortSignal.abort() })).toMatchObject({ ok: false, reason: "unavailable" });
    expect(f.uploads).toEqual([]);
  });

  it("an id that is a path", async () => {
    const f = open();
    mkdirSync(f.estates);
    writeFileSync(join(dir, "outside.estate"), "x");
    expect(await f.client.unpublish("../outside")).toMatchObject({ ok: false, reason: "gone" });
    expect(existsSync(join(dir, "outside.estate"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("anyone else on the computer: the file is the owner's alone", async () => {
    const f = open();
    const made = await f.publish([file("index.html")]);
    expect(statSync(join(f.estates, `${(made as { pageId: string }).pageId}.estate`)).mode & 0o777).toBe(0o600);
  });
});

it("says an Estate is online only while its record and its file are both there", async () => {
  const f = await setup(DOMAIN);
  const { id } = await f.publish(f.folder("site", { "index.html": "a" })), record = f.pages.store.get(id)!;
  expect(f.pages.online(record)).toBe(true);
  expect(f.pages.online({ ...record, audience: undefined })).toBe(true);
  rmSync(join(f.dataDir, "estates", `${id}.estate`));
  expect(f.pages.online(record)).toBe(false);
});

it("keeps an Estate that is online where it is after the choice changes, and sends only new ones the other way", async () => {
  let connected = true;
  const target = createEstateTarget({ dataDir: dir, address: ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: DOMAIN }), connected: () => connected, publishesOverConnection: true });
  const f = await setup(DOMAIN, undefined, target);
  const old = await f.publish(f.folder("old", { "index.html": "one" }));
  expect(old.status).toBe(200);

  expect(target.choose("link")).toBe(true);
  expect(await f.get(`/e/${old.id}/`)).toMatchObject({ status: 200, body: "one" });
  f.folder("old", { "index.html": "two" });
  expect(await f.publish("old")).toMatchObject({ status: 200, id: old.id });
  expect((await f.get(`/e/${old.id}/`)).body).toBe("two");

  // No publish over the connection exists yet, so the hosted client refuses it; nothing opens on this server instead.
  const fresh = f.folder("new", { "index.html": "new" });
  expect((await f.publish(fresh)).status).toBe(503);
  connected = false;
  expect(await f.publish(fresh)).toMatchObject({ status: 503, text: expect.stringContaining("The place an admin chose for new Estates doesn't work right now") });
  expect(f.pages.store.list().map((record) => record.pageId)).toEqual([old.id]);
  expect(readdirSync(join(f.dataDir, "estates"))).toEqual([`${old.id}.estate`]);

  expect(target.choose("server")).toBe(true);
  expect((await f.publish(fresh)).status).toBe(200);
  expect((await f.pages.publisher.unpublish({ pageId: old.id })).status).toBe(200);
});

it("sends nothing to Seira links when an admin chose this server and it no longer serves Estates", async () => {
  const asks = (address: string | null) => createEstateTarget({ dataDir: dir, address: address ? ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: address }) : null, connected: () => true, publishesOverConnection: true });
  expect(asks(TAILNET).choose("server")).toBe(true);
  const f = await setup(null, undefined, asks(null));
  expect(await f.publish(f.folder("site", { "index.html": "hi" }))).toMatchObject({ status: 503, text: expect.stringContaining("The place an admin chose for new Estates doesn't work right now") });
});

it("is not live when a page that is gone elsewhere gets its new link on a server other people sign in to", async () => {
  const site = join(dir, "site");
  mkdirSync(site);
  writeFileSync(join(site, "index.html"), "hi");
  const store = new PublishedPagesStore(join(dir, "pages.json")), id = "a".repeat(40);
  const answers = [{ ok: false, reason: "gone", message: "gone" }, { ok: true, pageId: id, url: `${TAILNET}/e/${id}/`, usage: { pages: 1, limit: 200 }, badge: false, access: "link", audience: "tailnet" }];
  const publisher = createPagePublisher({ client: { publish: async () => answers.shift(), unpublish: async () => { throw new Error("not asked"); } } as never, store,
    own: { on: false, takes: (page) => page === undefined, serves: () => true }, shared: () => true, patch: () => {} });
  store.published({ pageId: "old-page-1234", url: "https://old.example.test/", title: "Site", botId: "bot-1", source: realpathSync(site), card: null, live: true, signature: null });
  const outcome = await publisher.publish({ botId: "bot-1", threadId: "t", path: site, title: "Site", roots: [dir], post: () => "m1" });
  expect(answers).toEqual([]);
  expect(outcome.text).toContain("It is not live");
  expect(store.get(id)?.live).not.toBe(true);
});
