import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { DraftPage } from "../../shared/published-apps.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { closeMessageDb, closeMessageSearch } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type Message } from "../store.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadRoutes, type ThreadRouteDeps } from "./threads.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];

beforeEach(() => { closeMessageDb(); rmSync(DATA_DIR, { recursive: true, force: true }); });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  await closeMessageSearch();
  closeMessageDb();
});

async function serve(store: Store, thread: (threadId: string) => boolean = () => true): Promise<string> {
  const deps = {
    store, viewerFor: () => ({}),
    visibleTo: () => ({ everything: false, bot: () => true, group: () => true, thread, sections: () => [] }),
    hostedWorkspace: false, sessionCookie: "seira_session", sessions: {},
    loopback: { trust: "owner", localBrowsers: true }, lendingEnabled: () => false,
    workspaceAccess: () => null, desktopMutationToken: () => undefined, companionMutationToken: () => undefined, cliOwnerToken: () => undefined,
  } as unknown as ThreadRouteDeps;
  const routes = [createThreadRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const page = (title: string, at: number, source: "html" | "mcp" = "html") => ({
  role: "bot", kind: "app", text: "", at,
  app: { v: 1, source, title, doc: `doc-${title}`, rev: 0, bytes: 10, border: true, network: { connect: [], resources: [] } },
}) as unknown as Omit<Message, "id" | "at"> & { at: number };

async function drafts(base: string): Promise<DraftPage[]> {
  const res = await fetch(`${base}/api/draft-pages`);
  expect(res.status).toBe(200);
  return (await res.json() as { pages: DraftPage[] }).pages;
}

it("lists the pages bots showed in chats, newest first, with whose chat each is in", async () => {
  const store = new Store(() => sonnet);
  const scout = store.createBot({ name: "Scout" }, { seedMessages: false });
  const maker = store.createBot({ name: "Maker" }, { seedMessages: false });
  store.appendMessage(scout.threadId, page("Pitch slides", 1_000));
  store.appendMessage(maker.threadId, page("Landing mockup", 2_000));
  store.appendMessage(maker.threadId, page("Get time", 3_000, "mcp"));
  store.appendMessage(maker.threadId, { role: "bot", kind: "text", text: "Here it is" });
  const base = await serve(store);

  expect((await drafts(base)).map(({ title, name, botId, threadId }) => ({ title, name, botId, threadId }))).toEqual([
    { title: "Landing mockup", name: "Maker", botId: maker.id, threadId: maker.threadId },
    { title: "Pitch slides", name: "Scout", botId: scout.id, threadId: scout.threadId },
  ]);
});

it("leaves out a page in a chat this person can't read", async () => {
  const store = new Store(() => sonnet);
  const mine = store.createBot({ name: "Mine" }, { seedMessages: false });
  const theirs = store.createBot({ name: "Theirs" }, { seedMessages: false });
  store.appendMessage(mine.threadId, page("My deck", 1_000));
  store.appendMessage(theirs.threadId, page("Their deck", 2_000));
  const base = await serve(store, (threadId) => threadId === mine.threadId);

  expect((await drafts(base)).map((draft) => draft.title)).toEqual(["My deck"]);
});
