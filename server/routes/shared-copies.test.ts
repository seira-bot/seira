import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import type { PublishedPageCard } from "../../shared/published-page.ts";
import type { ShareState } from "../../shared/shared-copy.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { openDocumentStore, type DocumentStore } from "../documents/store.ts";
import { applyIncludedPagesMessage } from "../pages/access.ts";
import { ownEstatesAddress } from "../pages/own-estates.ts";
import { createPublishedPages } from "../pages/service.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { openSheetStore, type SheetStore } from "../sheets/store.ts";
import { FAKE_DESKTOP_TOKEN, FAKE_TOKEN_URL, fakePagesService } from "../testing/fake-pages.ts";
import type { PagesInternalContext } from "./published-pages.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const OWN = "https://seira.example.test";
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const ada = { kind: "person", id: "p_ada" } as const, mira = { kind: "bot", id: "mira" } as const;

let dir: string, documents: DocumentStore, sheets: SheetStore;
let hidden: string[], levels: Record<string, BotAccessLevel>, guests: string[], marked: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-shared-copies-"));
  documents = openDocumentStore(":memory:");
  sheets = openSheetStore(":memory:");
  hidden = [];
  levels = {};
  guests = [];
  marked = [];
  applyIncludedPagesMessage({ type: "seira:included-pages", access: { url: FAKE_TOKEN_URL, token: FAKE_DESKTOP_TOKEN } });
});
afterEach(() => {
  applyIncludedPagesMessage({ type: "seira:included-pages", access: null });
  documents.close();
  sheets.close();
  rmSync(dir, { recursive: true, force: true });
});

const visible = { thread: (id: string) => !hidden.includes(id), level: (id: string) => levels[id] ?? "chat" } as unknown as VisibleSet;
type Pages = Parameters<typeof createPublishedPages>[0];

function setup(options: Partial<Pages> & { access?: readonly string[]; quota?: number } = {}) {
  const { access, quota, ...pages } = options;
  const service = fakePagesService({ ...(access ? { access } : {}), ...(quota !== undefined ? { quota } : {}) });
  const cards: Array<{ threadId: string; card: PublishedPageCard }> = [];
  const made = createPublishedPages({
    dataDir: dir, cloudHome: null, patch: (_thread, messageId, _text, card) => { cards[Number(messageId)]!.card = card; }, fetch: (input, init) => service.fetch(input, init),
    originals: { documents, sheets, visible: () => visible, language: () => "en", guestDriven: (threadId) => guests.includes(threadId), markOutside: (threadId) => threadId === "chat" && marked.push(threadId) > 0,
      store: { botByThread: (threadId: string) => (threadId === "chat" ? { id: "mira" } : undefined), groupByThread: (threadId: string) => (threadId === "room" ? { memberIds: ["mira", "leo"] } : undefined) } as unknown as NonNullable<Pages["originals"]>["store"] },
    ...pages,
  });
  const call = async (handler: RouteHandler, method: string, path: string, body: unknown = {}) => {
    const reply: { status: number; body?: any } = { status: 0 };
    const out = await handler({
      req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://127.0.0.1"), path, method, auth, readBody: (async () => body) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, sent: unknown) => { reply.status = status; reply.body = sent; }) as RouteContext["json"],
    });
    return out === PASS ? { status: -1 } : reply;
  };
  const path = (id: string) => `/api/${id.startsWith("sht_") ? "sheets" : "documents"}/${id}/share`;
  const share = (id: string, body?: unknown) => call(made.copyRoutes[0]!, body === undefined ? "GET" : "POST", path(id), body);
  /** publish_page or unpublish_page, as the bot's turn in this conversation. */
  const tool = async (name: "publish" | "unpublish", body: Record<string, unknown>, turn: { threadId?: string; botId?: string } = {}) => {
    const reply: { status: number; body?: any } = { status: 0 }, threadId = turn.threadId ?? "chat";
    await made.internal({
      method: "POST", path: `/api/internal/pages/${name}`, res: {} as ServerResponse, botId: turn.botId ?? "mira", threadId, readBody: async () => ({ title: "x", ...body }),
      json: ((_res: ServerResponse, status: number, sent: unknown) => { reply.status = status; reply.body = sent; }) as PagesInternalContext["json"],
      requireActive: () => {}, signal: new AbortController().signal, folders: async () => ({ roots: [dir], vmWorkspace: null }),
      post: (_text, card, bundle) => { expect(bundle).toBeUndefined(); cards.push({ threadId, card }); return String(cards.length - 1); },
    });
    return reply;
  };
  const online = () => [...service.pages.values()].map((page) => page.files.get("index.html")!);
  return { ...made, service, cards, share, call, tool, online };
}

const write = (id: string, text: string) => documents.write(id, { ops: [{ op: "insert", block: { type: "paragraph", text } }], author: ada, base: null });
function brief(threadId = "chat", text = "Bread and cake") {
  const { id } = documents.create({ threadId, title: "Brief", creator: mira })!;
  write(id, text);
  return id;
}

describe("sharing a copy", () => {
  it("puts a document online as it is, then brings the same link up to date, and takes it down", async () => {
    const f = setup(), id = brief();
    expect((await f.share(id)).body).toEqual({ copy: null, choices: ["link"] });
    const first = (await f.share(id, { seq: 1 })).body as ShareState;
    expect(first.copy).toMatchObject({ seq: 1, access: "link", url: expect.stringMatching(/^https:/) });
    expect(first).not.toHaveProperty("masked");
    expect(f.online()).toEqual([expect.stringContaining("Bread and cake")]);

    write(id, "and coffee");
    expect((await f.share(id)).body.copy).toMatchObject({ seq: 1 });
    expect(f.online()[0]).not.toContain("and coffee");
    const second = (await f.share(id, { seq: 2, pageId: first.copy!.pageId })).body as ShareState;
    expect(second.copy).toMatchObject({ pageId: first.copy!.pageId, url: first.copy!.url, seq: 2 });
    expect(f.online()).toEqual([expect.stringContaining("and coffee")]);

    expect((await f.call(f.routes, "POST", `/api/published-pages/${first.copy!.pageId}/unpublish`)).status).toBe(200);
    expect(f.online()).toEqual([]);
    expect((await f.share(id)).body.copy).toBeNull();
    expect(f.cards).toEqual([]);
  });

  it("puts a sheet online with its values", async () => {
    const f = setup(), { id } = sheets.create({ threadId: "chat", title: "Costs", creator: ada })!;
    sheets.write(id, { ops: [{ op: "set", tab: "t1", at: "A1", values: [["2", "=A1*21"]] }], author: ada, base: null });
    expect((await f.share(id, { seq: 1 })).status).toBe(200);
    expect(f.online()[0]).toMatch(/>42/);
    expect(f.online()[0]).not.toContain("A1*21");
  });

  it("puts nothing online that the person has not seen, or at another link than the one they were shown", async () => {
    const f = setup(), id = brief();
    write(id, "a line they never read");
    for (const body of [{ seq: 1 }, { seq: 2, pageId: "abcdefghijklmnopqrstuvwxyz" }, { seq: 2, access: "invited" }]) {
      expect(await f.share(id, body), JSON.stringify(body)).toMatchObject({ status: 409, body: { code: "copy_changed" } });
    }
    expect(f.service.minted).toEqual([]);
    await f.share(id, { seq: 2 });
    expect(await f.share(id, { seq: 2 })).toMatchObject({ status: 409, body: { code: "copy_changed" } });
    expect(f.online()).toHaveLength(1);
    expect((await f.share(id, { seq: "2" })).status).toBe(400);
  });

  it("is only for someone who can see the conversation and write in it, with an admin's own app", async () => {
    const f = setup(), id = brief();
    hidden = ["chat"];
    expect(await f.share(id)).toMatchObject({ status: 404, body: { code: "document_not_found" } });
    expect((await f.share(id, { seq: 1 })).status).toBe(404);
    hidden = [];
    levels = { mira: "view" };
    expect(await f.share(id, { seq: 1 })).toMatchObject({ status: 403, body: { code: "document_read_only" } });
    levels = { mira: "none" };
    expect((await f.share(id, { seq: 1 })).status).toBe(404);
    levels = {};
    expect((await f.share("doc_ffffffffffffffff", { seq: 0 })).status).toBe(404);
    expect((await f.call(f.copyRoutes[0]!, "GET", `/api/sheets/${id}/share`)).status).toBe(404);
    expect(f.service.minted).toEqual([]);
    for (const kind of ["documents/doc_0123456789abcdef", "sheets/sht_0123456789abcdef"]) for (const method of ["GET", "POST"]) expect(requiredScope(method, `/api/${kind}/share`)).toBe("admin");
  });

  it("says why nothing was published: no sign-in, no pages left, or too big", async () => {
    const id = brief();
    expect(await setup({ quota: 0 }).share(id, { seq: 1 })).toMatchObject({ status: 402, body: { reason: "limit", card: { state: "limit", upgrade: true } } });
    applyIncludedPagesMessage({ type: "seira:included-pages", access: null });
    const f = setup();
    expect(await f.share(id, { seq: 1 })).toMatchObject({ status: 403, body: { reason: "sign_in" } });
    expect((await f.share(id)).body.copy).toBeNull();
    const { id: big } = sheets.create({ threadId: "chat", title: "Big", creator: ada })!;
    for (let at = 0; at < 3; at++) sheets.write(big, { ops: [{ op: "set", tab: "t1", at: `${"ABC"[at]}1`, values: Array.from({ length: 100 }, () => ["&".repeat(5_000)]) }], author: ada, base: null });
    expect(await f.share(big, { seq: 3 })).toMatchObject({ status: 413, body: { code: "copy_too_big" } });
  });

  it("says that a key in the text was hidden", async () => {
    const f = setup(), key = `sk-${"a1B2".repeat(8)}`, id = brief("chat", `Use ${key}`);
    const { body } = await f.share(id, { seq: 1 });
    expect(body).toMatchObject({ masked: true });
    expect(body).not.toHaveProperty("cut");
    expect(f.online()[0]).not.toContain(key);
  });

  it("asks to check the copy when it hid something and when the original only mentions a password, and so does the bot's answer", async () => {
    const f = setup(), ask = "Ask the person to check the copy before they send the link.";
    const only = brief("chat", "The password is on the door"), plain = brief(), hides = brief("chat", "password=hunter2hunter2");
    const { body } = await f.share(only, { seq: 1 });
    expect(body).toMatchObject({ check: true });
    expect(body).not.toHaveProperty("masked");
    expect((await f.share(plain, { seq: 1 })).body).not.toHaveProperty("check");
    expect((await f.tool("publish", { path: only })).body.text).toContain(ask);
    expect((await f.tool("publish", { path: hides })).body.text).toContain(ask);
    expect((await f.tool("publish", { path: plain })).body.text).not.toContain(ask);
  });

  it("says when all text after a private key was hidden, since that key has no last line", async () => {
    const f = setup(), id = brief("chat", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect((await f.share(id, { seq: 1 })).body).toMatchObject({ masked: true, cut: true });
  });

  it("keeps a page whose upload got no answer, so it can be published again or taken down", async () => {
    let lost = true;
    const f = setup(), id = brief();
    const flaky = setup({ fetch: async (input, init) => { if (lost && init?.method === "PUT") throw new TypeError("fetch failed"); return f.service.fetch(input, init); } });
    expect((await flaky.share(id, { seq: 1 })).status).toBe(503);
    const { copy } = (await flaky.share(id)).body as ShareState;
    expect(copy).toMatchObject({ uncertain: true, seq: 1 });
    lost = false;
    expect((await flaky.share(id, { seq: 1, pageId: copy!.pageId })).body.copy).toMatchObject({ pageId: expect.any(String), seq: 1 });
    expect((await flaky.share(id)).body.copy).not.toHaveProperty("uncertain");
  });
});

describe("who can open a copy", () => {
  const access = ["invited", "team", "link"];

  it("is a choice only once Seira links can be shared, and stays as narrow when the page gets a new link", async () => {
    const id = brief();
    expect((await setup({ access }).share(id)).body.choices).toEqual(["link"]);
    const f = setup({ access, sharing: true });
    expect((await f.share(id)).body.choices).toEqual(["link", "invited"]);
    const { copy } = (await f.share(id, { seq: 1, access: "invited" })).body as ShareState;
    expect([...f.service.pages.values()].map((page) => page.access)).toEqual(["invited"]);
    // The fake service answers no question about a page's access, so the label may not claim it is private.
    expect(copy).toMatchObject({ access: "unknown", shareUrl: expect.stringContaining(copy!.pageId) });

    f.service.pages.clear();
    const again = (await f.share(id, { seq: 1, pageId: copy!.pageId })).body as ShareState;
    expect(again.copy!.pageId).not.toBe(copy!.pageId);
    expect([...f.service.pages.values()].map((page) => page.access)).toEqual(["invited"]);
  });

  it("keeps a copy's limit when its page is gone and the new one can't be made yet", async () => {
    const f = setup({ access, sharing: true }), id = brief();
    const { copy } = (await f.share(id, { seq: 1, access: "invited" })).body as ShareState;
    f.service.pages.clear();
    f.service.state.quota = 0;
    expect((await f.share(id, { seq: 1, pageId: copy!.pageId })).status).toBe(402);
    f.service.state.quota = 5;
    const { copy: kept } = (await f.share(id)).body as ShareState;
    expect(kept).toMatchObject({ pageId: copy!.pageId });
    expect((await f.share(id, { seq: 1, pageId: kept!.pageId })).status).toBe(200);
    expect([...f.service.pages.values()].map((page) => page.access)).toEqual(["invited"]);
  });

  it("puts a copy that was taken down meanwhile back online for nobody", async () => {
    const id = brief();
    let arrived!: () => void, answer!: () => void;
    const asked = new Promise<void>((done) => { arrived = done; }), answered = new Promise<void>((done) => { answer = done; });
    const f = setup({ access, sharing: true, fetch: async (input, init) => {
      if (init?.method === "DELETE") { arrived(); await answered; }
      return f.service.fetch(input, init);
    } });
    const { copy } = (await f.share(id, { seq: 1, access: "invited" })).body as ShareState;
    const down = f.call(f.routes, "POST", `/api/published-pages/${copy!.pageId}/unpublish`);
    await asked;
    const update = f.share(id, { seq: 1, pageId: copy!.pageId }), byBot = f.tool("publish", { path: id });
    answer();
    expect((await down).status).toBe(200);
    expect(await update).toMatchObject({ status: 409, body: { code: "copy_changed" } });
    expect(await byBot).toMatchObject({ status: 409, body: { error: expect.stringContaining("taken down") } });
    expect(f.service.pages.size).toBe(0);
    // Asked again, with nothing online, the person is shown who a new link is for.
    expect((await f.share(id)).body.copy).toBeNull();
  });

  it("publishes nothing when the service can't keep it to invited people", async () => {
    const f = setup({ sharing: true }), id = brief();
    expect(await f.share(id, { seq: 1, access: "invited" })).toMatchObject({ status: 400, body: { reason: "refused" } });
    expect(f.online()).toEqual([]);
    expect((await f.share(id)).body.copy).toBeNull();
  });

  it("is its owner's alone from a self-hosted server's connection, and nobody's while an admin's choice doesn't work", async () => {
    applyIncludedPagesMessage({ type: "seira:included-pages", access: null });
    const id = brief(), connection = { url: `${OWN}/grant`, withCredential: async () => null };
    expect((await setup({ selfHosted: true, connection }).share(id)).body.choices).toEqual(["invited"]);
    const waits = { current: () => null, waits: () => true, status: () => ({ server: null, link: true }) } as unknown as Pages["target"];
    const f = setup({ selfHosted: true, target: waits });
    expect((await f.share(id)).body.choices).toEqual([]);
    expect(await f.share(id, { seq: 1 })).toMatchObject({ status: 503, body: { error: expect.stringContaining("An admin can choose again") } });
  });

  it("is anyone with the link on a server that serves its own, where a link that stopped opening counts as none", async () => {
    const own = (origin: string | null) => setup({ selfHosted: true, ownAddress: origin ? ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: origin }) : null, fetch: async () => { throw new Error("nothing may leave this server"); } });
    const id = brief(), f = own(OWN), { copy } = (await f.share(id, { seq: 1 })).body as ShareState;
    expect(copy).toMatchObject({ access: "link", url: `${OWN}/e/${copy!.pageId}/` });
    expect(readdirSync(join(dir, "estates"))).toEqual([`${copy!.pageId}.estate`]);

    const moved = own("https://box.tail1234.ts.net");
    expect((await moved.share(id)).body).toEqual({ copy: null, choices: ["tailnet"] });
    expect((await moved.share(id, { seq: 1 })).body.copy).toMatchObject({ access: "tailnet", url: expect.stringContaining("box.tail1234.ts.net") });
    expect(readdirSync(join(dir, "estates"))).toHaveLength(1);
  });

  it("names the link of a copy made before this server had its own, which it can't change", async () => {
    const id = brief(), before = (await setup().share(id, { seq: 1 })).body.copy.url as string;
    const f = setup({ selfHosted: true, ownAddress: ownEstatesAddress({ SEIRA_OWN_ESTATES_URL: OWN }) });
    expect((await f.share(id)).body).toEqual({ copy: null, choices: ["link"], elsewhere: before });
    expect((await f.share(id, { seq: 1 })).body.copy.url).toContain(OWN);
    expect((await f.share(id)).body).not.toHaveProperty("elsewhere");
  });
});

describe("a bot sharing a copy", () => {
  it("publishes and takes down by the document's id, and a room's document keeps one link whichever bot does it", async () => {
    const f = setup(), id = brief("room");
    const first = await f.tool("publish", { path: id }, { threadId: "room" });
    expect(first).toMatchObject({ status: 200, body: { text: expect.stringContaining("read-only copy of the document as it is now, without its pictures") } });
    expect(first.body.text).toContain("Anyone with the link can open it; say so in your reply.");
    write(id, "and coffee");
    expect((await f.tool("publish", { path: id }, { threadId: "room", botId: "leo" })).body.text).toContain("at the same link");
    expect(f.online()).toEqual([expect.stringContaining("and coffee")]);
    expect((await f.share(id)).body.copy).toMatchObject({ seq: 2 });
    expect(f.cards.map(({ threadId, card }) => [threadId, card.state])).toEqual([["room", "live"], ["room", "live"]]);
    expect((await f.tool("unpublish", { path: id }, { threadId: "room", botId: "leo" })).status).toBe(200);
    expect(f.online()).toEqual([]);
    expect(f.cards.map(({ card }) => card.state)).toEqual(["unpublished", "unpublished"]);
    expect((await f.tool("unpublish", { path: id }, { threadId: "room" })).status).toBe(404);
  });

  it("counts as a read of what a guest wrote, and stays off where the conversation can't be marked; a person's Share does not", async () => {
    const f = setup(), plain = brief(), id = brief(), inRoom = brief("room");
    const get = documents.get.bind(documents);
    vi.spyOn(documents, "get").mockImplementation((wanted, reader) => { const doc = get(wanted, reader); return doc && wanted !== plain ? { ...doc, guestWrote: true } : doc; });
    expect((await f.tool("publish", { path: plain })).status).toBe(200);
    expect((await f.share(id, { seq: 1 })).status).toBe(200);
    expect(marked).toEqual([]);
    expect((await f.tool("publish", { path: id })).status).toBe(200);
    expect(marked).toEqual(["chat"]);
    const pages = f.online().length;
    expect((await f.tool("publish", { path: inRoom }, { threadId: "room" })).status).toBe(403);
    expect(f.online()).toHaveLength(pages);
  });

  it("reaches only its own conversation's documents, and never for a guest", async () => {
    const f = setup(), id = brief("room");
    expect((await f.tool("publish", { path: id })).status).toBe(404);
    await f.share(id, { seq: 1 });
    expect((await f.tool("unpublish", { path: id })).status).toBe(404);
    guests = ["room"];
    const { pageId } = (await f.share(id)).body.copy;
    for (const [name, body] of [["publish", { path: id }], ["unpublish", { path: id }], ["unpublish", { page_id: pageId }]] as const) {
      expect(await f.tool(name, body, { threadId: "room" }), name).toMatchObject({ status: 403, body: { error: expect.stringContaining("owner") } });
    }
    expect(f.online()).toHaveLength(1);
  });

  it("says that a copy is never live, and never puts a folder's page over one", async () => {
    const f = setup(), id = brief();
    expect(await f.tool("publish", { path: id, live: true })).toMatchObject({ status: 400, body: { error: expect.stringContaining("can't be live") } });
    expect(f.service.minted).toEqual([]);
    const { pageId } = (await f.share(id, { seq: 1 })).body.copy;
    const outcome = await f.publisher.publishFiles({ botId: "mira", threadId: "chat", title: "Site", pageId, source: "/work/site", files: [{ path: "index.html", data: Buffer.from("site") }], post: () => null });
    expect(outcome).toMatchObject({ status: 409, text: expect.stringContaining("copy of a document") });
    expect(f.online()).toEqual([expect.stringContaining("Bread and cake")]);
  });
});
