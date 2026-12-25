// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DraftPage, PublishedApp } from "../../../shared/published-apps";
import type { DocumentSummary } from "../../../shared/document";
import type { WhiteboardSummary } from "../../../shared/whiteboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  state: {
    bots: [{ id: "mira", name: "Mira", threadId: "main", tasks: [{ threadId: "main" }, { threadId: "ada-chat" }] }],
    groups: [{ id: "launch", threadId: "room-thread", tasks: [] }],
  },
  dispatch: vi.fn(),
  api: vi.fn(),
  opened: [] as string[],
  previews: [] as unknown[],
  boardsOpened: [] as unknown[],
  landed: [] as unknown[],
}));
class FakeApiError extends Error {
  status: number; body?: Record<string, unknown>;
  constructor(message: string, status: number, body?: Record<string, unknown>) { super(message); this.status = status; this.body = body; }
}
vi.mock("@/state/store", () => ({ useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) }));
vi.mock("@/state/api", () => ({ api: fixture.api, ApiError: FakeApiError }));
vi.mock("@/lib/app-links", () => ({ openExternalLink: async (url: string) => { fixture.opened.push(url); } }));
vi.mock("@/lib/document-open", () => ({ openDocument: (threadId: string, documentId: string) => { fixture.boardsOpened.push({ threadId, documentId }); } }));
vi.mock("@/lib/whiteboard-open", () => ({ openWhiteboard: (threadId: string, ref: unknown) => { fixture.boardsOpened.push({ threadId, ref }); } }));
vi.mock("@/lib/focus-message", () => ({ landOnSearchHit: async (hit: unknown) => { fixture.landed.push(hit); } }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/lib/app-preview", () => ({ openAppPreview: (preview: unknown) => { fixture.previews.push(preview); }, closeAppPreview: () => {}, useAppPreview: () => null }));

const { chatFor, PublishedAppsPage } = await import("./PublishedAppsPage");

const NOW = Date.parse("2026-11-11T12:00:00Z");
const SITE: PublishedApp = {
  id: "netlify-mira-s1", source: "netlify", title: "Bakery order page", url: "https://bright-bakery.netlify.app/", bot: { id: "mira", name: "Mira" }, threadId: "ada-chat",
  publishedAt: NOW - 2 * 3_600_000, access: "public", manageUrl: "https://app.netlify.com/projects/bright-bakery", canDelete: true,
};
const PAGE: PublishedApp = {
  id: "page-abcdefghijklmnopqrstuvwxyz", source: "page", title: "Sales report", url: "https://abcdefghijklmnopqrstuvwxyz.seira.page/", bot: { id: "mira", name: "Mira" }, threadId: "main",
  publishedAt: NOW - 3 * 86_400_000, access: "link", canDelete: true,
};
const TEAM_ONLY: PublishedApp = { ...SITE, id: "netlify-mira-s2", title: "Staff rota", url: "https://staff-rota.netlify.app/", access: "netlify-team", canDelete: false, threadId: "room-thread" };
const ORPHAN: PublishedApp = { ...PAGE, id: "page-orphan00000000000000000", title: "Old page", bot: { id: "gone", name: "" }, threadId: "gone-thread" };

let root: Root;
let host: HTMLElement;
let apps: PublishedApp[];
let included: { used: number; max: number } | undefined;
let deleteAnswer: () => Promise<unknown>;
let boards: WhiteboardSummary[];
let pages: DraftPage[];
let docs: DocumentSummary[];
const draftPage = (messageId: string, title: string, ago: number, owner: { botId: string } | { groupId: string } = { botId: "mira" }, name = "Mira"): DraftPage => ({
  threadId: "botId" in owner ? "ada-chat" : "room-thread", messageId, title, at: NOW - ago, name, ...owner,
});
const board = (id: string, threadId: string, title: string): WhiteboardSummary => ({
  id, threadId, title, pages: [{ id: "p1", name: "Page 1" }], seq: 3, elementCount: 4, createdBy: { kind: "bot", id: "mira" },
  createdAt: NOW - 86_400_000, updatedAt: NOW - 3_600_000,
} as WhiteboardSummary);
const deletes: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  apps = [SITE, PAGE, TEAM_ONLY, ORPHAN];
  included = undefined;
  boards = [];
  pages = [];
  docs = [];
  fixture.boardsOpened.length = 0;
  fixture.landed.length = 0;
  deleteAnswer = async () => ({ ok: true });
  deletes.length = 0;
  fixture.opened.length = 0;
  fixture.previews.length = 0;
  fixture.dispatch.mockReset();
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/published-apps") return { apps, ...(included ? { included } : {}) };
    if (path === "/api/published-apps/delete" && init?.method === "POST") {
      const { id } = JSON.parse(init.body!) as { id: string };
      deletes.push(id);
      const answer = await deleteAnswer();
      apps = apps.filter((app) => app.id !== id);
      return answer;
    }
    if (path.startsWith("/api/published-apps/framing")) return { framing: "allowed" };
    if (path === "/api/whiteboards?recent=1") return { whiteboards: boards };
    if (path === "/api/draft-pages") return { pages };
    if (path === "/api/documents?recent=1") return { documents: docs };
    throw new Error(`unexpected ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

const show = () => act(async () => root.render(createElement(PublishedAppsPage)));
const card = (id: string) => host.querySelector<HTMLElement>(`[data-published-app="${id}"]`)!;
const button = (within: ParentNode, name: string) => [...within.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === name)!;
const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]');

describe("the Estates page", () => {
  it("says what it is for and how to get the first app when nothing is published", async () => {
    apps = [];
    await show();
    expect(host.querySelector("h1")?.textContent).toBe("Estates");
    expect(host.textContent).toContain("No Estates yet");
    expect(host.textContent).not.toContain("Everything your bots put online, in one place");
    expect(host.textContent).toContain("Ask a bot to build a site or app and publish it.");
    expect(host.querySelector("[data-published-app]")).toBeNull();
  });

  it("shows one card for each app from both sources, with its name, bot, when it was published and who can see it", async () => {
    await show();
    expect(host.textContent).toContain("Everything your bots put online, in one place");
    expect([...host.querySelectorAll("[data-published-app]")].map((one) => `${one.getAttribute("data-source")}:${one.querySelector("h2")?.textContent}`))
      .toEqual(["netlify:Bakery order page", "page:Sales report", "netlify:Staff rota", "page:Old page"]);
    expect(card(SITE.id).textContent).toContain("Mira · 2 hr ago");
    expect(card(SITE.id).querySelector("[data-app-access]")?.textContent).toBe("Public");
    expect(card(TEAM_ONLY.id).querySelector("[data-app-access]")?.textContent).toBe("Only your Netlify team");
    expect(card(PAGE.id).querySelector("[data-app-access]")?.textContent).toBe("Anyone with the link");
    expect(card(PAGE.id).textContent).toContain("Mira · 3 days ago");
  });

  it("offers Manage on Netlify only for a Netlify site, Delete only where the viewer may, and no chat for a bot that is gone", async () => {
    await show();
    const labels = (id: string) => [...card(id).querySelectorAll("button")].map((one) => one.getAttribute("aria-label") ?? one.textContent);
    expect(labels(SITE.id)).toEqual(["Preview Bakery order page", "Preview", "Open", "Copy link", "Ask Mira to change it", "Manage on Netlify", "Delete Bakery order page"]);
    expect(labels(PAGE.id)).toEqual(["Preview Sales report", "Preview", "Open", "Copy link", "Ask Mira to change it", "Delete Sales report"]);
    expect(labels(TEAM_ONLY.id)).toEqual(["Preview Staff rota", "Preview", "Open", "Copy link", "Ask Mira to change it", "Manage on Netlify"]);
    expect(labels(ORPHAN.id)).toEqual(["Preview Old page", "Preview", "Open", "Copy link", "Delete Old page"]);
  });

  it("opens the app and its Netlify page outside the app, and copies its link", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    await show();
    act(() => button(card(SITE.id), "Open").click());
    act(() => button(card(SITE.id), "Manage on Netlify").click());
    expect(fixture.opened).toEqual([SITE.url, SITE.manageUrl]);
    await act(async () => button(card(SITE.id), "Copy link").click());
    expect(writeText).toHaveBeenCalledWith(SITE.url);
    vi.unstubAllGlobals();
  });

  it("says who can open a private Seira link and opens its share page outside the app, never previewing it in a frame", async () => {
    const PRIVATE: PublishedApp = { ...PAGE, id: "page-private0000000000000000", title: "Board notes", access: "invited", shareUrl: "https://cloud.example/e/share?page=private0000000000000000" };
    apps = [PRIVATE, { ...PAGE, access: "team" }];
    await show();
    expect(card(PRIVATE.id).querySelector("[data-app-access]")?.textContent).toBe("Only people you invite");
    expect(card(PAGE.id).querySelector("[data-app-access]")?.textContent).toBe("Your team");
    expect(card(PAGE.id).querySelector("[data-app-share]")).toBeNull();
    expect(card(PRIVATE.id).querySelector("iframe")).toBeNull();
    act(() => button(card(PRIVATE.id), "Share").click());
    expect(fixture.opened).toEqual([PRIVATE.shareUrl]);
  });

  it("opens the bot's conversation about the app from Ask, and the room for one published in a room", async () => {
    await show();
    act(() => button(card(SITE.id), "Ask Mira to change it").click());
    act(() => button(card(TEAM_ONLY.id), "Ask Mira to change it").click());
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "switchTask", botId: "mira", threadId: "ada-chat" }, { type: "select", id: "launch" }]);
    expect(chatFor({ ...SITE, threadId: undefined }, fixture.state as never)).toEqual({ type: "select", id: "mira" });
    expect(chatFor({ ...SITE, threadId: "someone-elses" }, fixture.state as never)).toEqual({ type: "select", id: "mira" });
    expect(chatFor(ORPHAN, fixture.state as never)).toBeNull();
  });

  it("opens the preview beside that bot's conversation, in place of any other side panel", async () => {
    await show();
    act(() => button(card(SITE.id), "Preview").click());
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "switchTask", botId: "mira", threadId: "ada-chat" },
      { type: "toggleComputer", open: false }, { type: "toggleSettings", open: false }, { type: "toggleInspector", open: false }, { type: "toggleActivity", open: false },
    ]);
    expect(fixture.previews).toEqual([{ url: SITE.url, title: "Bakery order page" }]);
    act(() => button(card(TEAM_ONLY.id), "Preview Staff rota").click());
    expect(fixture.previews[1]).toEqual({ url: TEAM_ONLY.url, title: "Staff rota", loginOnly: true });
    fixture.dispatch.mockReset();
    act(() => button(card(ORPHAN.id), "Preview").click());
    expect(fixture.dispatch.mock.calls[0]![0]).toEqual({ type: "showChat" });
  });

  it("deletes only after a confirmation that names the app and says the link stops working for everyone for good", async () => {
    await show();
    act(() => button(card(SITE.id), "Delete Bakery order page").click());
    expect(dialog()?.textContent).toContain("Delete “Bakery order page”?");
    expect(dialog()?.textContent).toContain("Its link will stop working for everyone. This can't be undone.");
    expect(document.activeElement?.textContent).toBe("Cancel");
    act(() => button(dialog()!, "Cancel").click());
    expect(dialog()).toBeNull();
    expect(deletes).toEqual([]);

    act(() => button(card(SITE.id), "Delete Bakery order page").click());
    await act(async () => button(dialog()!, "Delete").click());
    expect(deletes).toEqual([SITE.id]);
    expect(dialog()).toBeNull();
    expect(host.querySelector(`[data-published-app="${SITE.id}"]`)).toBeNull();
    expect(host.querySelectorAll("[data-published-app]")).toHaveLength(3);
  });

  it("says why a Netlify site could not be deleted from here and offers Manage on Netlify, keeping the card", async () => {
    deleteAnswer = async () => { throw new FakeApiError("No saved Netlify token", 409, { error: "No saved Netlify token", code: "no_token", manageUrl: SITE.manageUrl }); };
    await show();
    act(() => button(card(SITE.id), "Delete Bakery order page").click());
    await act(async () => button(dialog()!, "Delete").click());
    const alert = card(SITE.id).querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("This app can't be deleted from here: there is no saved Netlify token to use. Delete it on Netlify instead.");
    act(() => button(alert, "Manage on Netlify").click());
    expect(fixture.opened).toEqual([SITE.manageUrl]);
    expect(host.querySelectorAll("[data-published-app]")).toHaveLength(4);
  });

  it("never offers a Manage link the list did not give, and says plainly when a delete is refused or fails", async () => {
    await show();
    for (const [code, text] of [["token_refused", "Netlify refused the saved token"], ["forbidden", "This app isn't yours to delete."], ["failed", "This app couldn't be deleted. Try again."], ["surprise", "This app couldn't be deleted. Try again."]] as const) {
      deleteAnswer = async () => { throw new FakeApiError("x", 409, { code, manageUrl: "https://evil.test/login" }); };
      act(() => button(card(SITE.id), "Delete Bakery order page").click());
      await act(async () => button(dialog()!, "Delete").click());
      const alert = card(SITE.id).querySelector('[role="alert"]')!;
      expect(alert.textContent, code).toContain(text);
      expect(alert.querySelector("button"), code).toBeNull();
    }
  });

  it("drops a card whose app was already gone", async () => {
    deleteAnswer = async () => { apps = apps.filter((app) => app.id !== PAGE.id); throw new FakeApiError("No such published app.", 404, { code: "gone" }); };
    await show();
    act(() => button(card(PAGE.id), "Delete Sales report").click());
    await act(async () => button(dialog()!, "Delete").click());
    expect(host.querySelector(`[data-published-app="${PAGE.id}"]`)).toBeNull();
  });

  it("says the list could not be loaded and loads it on Try again", async () => {
    fixture.api.mockRejectedValueOnce(new Error("offline"));
    await show();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Your Estates couldn't be loaded.");
    await act(async () => button(host, "Try again").click());
    expect(host.querySelectorAll("[data-published-app]")).toHaveLength(4);
  });

  it("goes back to the chat from the header's Back", async () => {
    await show();
    act(() => button(host, "Back").click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showChat" });
  });
});

describe("apps on the hosting the Cloud plan includes", () => {
  const INCLUDED: PublishedApp = {
    id: "included-app-5d0c1b7e9a3f4c62b8e1d2a4f6c80913", source: "included", title: "Bakery order page", url: "https://mb-3f9c2a17d04e8b65.netlify.app/", bot: { id: "mira", name: "Mira" },
    threadId: "ada-chat", publishedAt: NOW - 3_600_000, access: "public", canDelete: true,
  };
  const TAKEN_DOWN: PublishedApp = { ...INCLUDED, id: "included-app-taken", title: "Flash sale", access: "unknown", status: "taken_down" };
  const NOT_LIVE: PublishedApp = { ...INCLUDED, id: "included-app-new", title: "Staff rota", url: "", access: "unknown", status: "not_live" };
  const FOLDERLESS: PublishedApp = { ...INCLUDED, id: "included-app-orphan", title: "Old shop", bot: { id: "", name: "" }, threadId: undefined };
  const labels = (id: string) => [...card(id).querySelectorAll("button")].map((one) => one.getAttribute("aria-label") ?? one.textContent);

  it("says plainly where each app is hosted", async () => {
    apps = [INCLUDED, SITE, PAGE];
    await show();
    expect([INCLUDED, SITE, PAGE].map((app) => card(app.id).querySelector("[data-app-source]")?.textContent)).toEqual(["Included hosting", "Your Netlify", "Seira page"]);
    expect(card(INCLUDED.id).getAttribute("data-source")).toBe("included");
    expect(card(INCLUDED.id).querySelector("[data-app-access]")?.textContent).toBe("Public");
  });

  it("gives an included app Preview, Open, Copy link, Ask the bot and Delete, and no Netlify page to manage", async () => {
    apps = [INCLUDED];
    await show();
    expect(labels(INCLUDED.id)).toEqual(["Preview Bakery order page", "Preview", "Open", "Copy link", "Ask Mira to change it", "Delete Bakery order page"]);
    act(() => button(card(INCLUDED.id), "Open").click());
    expect(fixture.opened).toEqual([INCLUDED.url]);
    act(() => button(card(INCLUDED.id), "Preview").click());
    expect(fixture.previews).toEqual([{ url: INCLUDED.url, title: "Bakery order page" }]);
    act(() => button(card(INCLUDED.id), "Delete Bakery order page").click());
    await act(async () => button(dialog()!, "Delete").click());
    expect(deletes).toEqual([INCLUDED.id]);
    expect(host.querySelector(`[data-published-app="${INCLUDED.id}"]`)).toBeNull();
  });

  it("shows an app Seira took down as taken down, with nothing to open, preview or copy", async () => {
    apps = [TAKEN_DOWN, NOT_LIVE, FOLDERLESS];
    await show();
    expect(card(TAKEN_DOWN.id).querySelector("[data-app-status]")?.textContent).toBe("Taken down");
    expect(card(TAKEN_DOWN.id).querySelector("[data-app-access]")).toBeNull();
    expect(labels(TAKEN_DOWN.id)).toEqual(["Ask Mira to change it", "Delete Flash sale"]);
    expect(card(TAKEN_DOWN.id).querySelector("iframe")).toBeNull();
    expect(card(TAKEN_DOWN.id).querySelector("[data-app-thumb]")?.getAttribute("data-app-thumb")).toBe("tile");
    expect(card(NOT_LIVE.id).querySelector("[data-app-status]")?.textContent).toBe("Not online yet");
    expect(labels(NOT_LIVE.id)).toEqual(["Ask Mira to change it", "Delete Staff rota"]);
    expect(labels(FOLDERLESS.id)).toEqual(["Preview Old shop", "Preview", "Open", "Copy link", "Delete Old shop"]);
  });

  it("shows how many of the plan's apps are in use in one quiet line, and no line where the plan has no hosting", async () => {
    apps = [INCLUDED];
    included = { used: 3, max: 10 };
    await show();
    const line = host.querySelector("[data-included-apps]");
    expect(line?.textContent).toBe("3 of 10 apps included in your plan");
    expect(line?.getAttribute("data-included-apps")).toBe("3/10");
    act(() => root.unmount());
    root = createRoot(host);
    included = undefined;
    await show();
    expect(host.querySelector("[data-included-apps]")).toBeNull();
    expect(host.textContent).not.toContain("included in your plan");
  });

  it("keeps the count beside the empty page, so a new plan says what it includes", async () => {
    apps = [];
    included = { used: 0, max: 5 };
    await show();
    expect(host.querySelector("[data-included-apps]")?.textContent).toBe("0 of 5 apps included in your plan");
    expect(host.textContent).toContain("No Estates yet");
  });
});


describe("drafts on the Estates page", () => {
  it("lists the whiteboards of the person's chats under Drafts, with the chat's name, and opens one beside its chat", async () => {
    boards = [board("b-task", "ada-chat", "Launch plan"), board("b-room", "room-thread", "Room map")];
    fixture.state.groups[0] = { ...fixture.state.groups[0], name: "Launch" } as typeof fixture.state.groups[0];
    await show();
    const drafts = host.querySelector<HTMLElement>("[data-estates-drafts]")!;
    expect(drafts.getAttribute("data-estates-drafts")).toBe("2");
    expect(drafts.querySelector("h2")?.textContent).toBe("Drafts");
    const task = drafts.querySelector<HTMLElement>('[data-draft-board="b-task"]')!;
    expect(task.textContent).toContain("Launch plan");
    expect(task.textContent).toContain("Mira · 1 hr ago");
    expect(task.querySelector("[data-draft-badge]")?.textContent).toBe("Draft");
    await act(async () => button(task, "Open Launch plan beside its chat").click());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "mira", threadId: "ada-chat" });
    expect(fixture.boardsOpened).toEqual([{ threadId: "ada-chat", ref: { boardId: "b-task" } }]);
    const room = drafts.querySelector<HTMLElement>('[data-draft-board="b-room"]')!;
    await act(async () => button(room, "Open Room map beside its chat").click());
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "select", id: "launch" });
  });

  it("shows drafts instead of the empty page when nothing is online, and no Open for a chat that is gone", async () => {
    apps = [];
    boards = [board("b-gone", "gone-thread", "Old sketch")];
    await show();
    expect(host.textContent).not.toContain("No Estates yet");
    const gone = host.querySelector<HTMLElement>('[data-draft-board="b-gone"]')!;
    expect(gone.querySelectorAll("button")).toHaveLength(0);
  });

  it("lists the pages bots showed in chats as App drafts and shows one in its chat", async () => {
    pages = [draftPage("m-deck", "Pitch slides", 2 * 3_600_000)];
    await show();
    const deck = host.querySelector<HTMLElement>('[data-draft-page="m-deck"]')!;
    expect(deck.textContent).toContain("Pitch slides");
    expect(deck.textContent).toContain("Mira · 2 hr ago");
    expect(deck.textContent).toContain("App");
    expect(deck.querySelector("[data-draft-badge]")?.textContent).toBe("Draft");
    await act(async () => button(deck, "Show Pitch slides in its chat").click());
    expect(fixture.landed).toEqual([expect.objectContaining({ botId: "mira", threadId: "ada-chat", messageId: "m-deck", onActivePath: true })]);
    expect(host.querySelector("[data-draft-filter]")).toBeNull();
  });

  it("lists whiteboards and apps newest first and filters them by kind, with counts", async () => {
    boards = [board("b-task", "ada-chat", "Launch plan")];
    pages = [draftPage("m-new", "New mockup", 60_000), draftPage("m-old", "Old deck", 2 * 86_400_000, { groupId: "launch" }, "Launch")];
    await show();
    const drafts = host.querySelector<HTMLElement>("[data-estates-drafts]")!;
    const order = () => [...drafts.querySelectorAll("li")].map((one) => one.getAttribute("data-draft-page") ?? one.getAttribute("data-draft-board"));
    expect(order()).toEqual(["m-new", "b-task", "m-old"]);
    const chips = [...drafts.querySelectorAll<HTMLButtonElement>("[data-draft-filter]")];
    expect(chips.map((chip) => chip.textContent)).toEqual(["All (3)", "Whiteboards (1)", "Apps (2)"]);
    expect(chips[0]!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => chips[2]!.click());
    expect(order()).toEqual(["m-new", "m-old"]);
    await act(async () => chips[1]!.click());
    expect(order()).toEqual(["b-task"]);
  });

  it("lists documents as drafts with their own filter, and opens one beside its chat", async () => {
    boards = [board("b-task", "ada-chat", "Launch plan")];
    docs = [{ id: "doc_0000000000000001", threadId: "ada-chat", title: "Launch brief", seq: 4, blockCount: 6, createdBy: { kind: "bot", id: "mira" }, createdAt: NOW - 86_400_000, updatedAt: NOW - 60_000 }];
    await show();
    const doc = host.querySelector<HTMLElement>('[data-draft-document="doc_0000000000000001"]')!;
    expect(doc.textContent).toContain("Launch brief");
    expect(doc.textContent).toContain("Document");
    expect([...host.querySelectorAll("[data-draft-filter]")].map((chip) => chip.textContent)).toEqual(["All (2)", "Whiteboards (1)", "Documents (1)"]);
    act(() => host.querySelector<HTMLButtonElement>('[data-draft-filter="documents"]')!.click());
    expect(host.querySelectorAll("[data-draft-board], [data-draft-document]")).toHaveLength(1);
    await act(async () => button(doc, "Open Launch brief beside its chat").click());
    expect(fixture.boardsOpened).toEqual([{ threadId: "ada-chat", documentId: "doc_0000000000000001" }]);
  });

  it("lists a shared document once, as an Estate that opens the document, and says it outlives its link", async () => {
    docs = [{ id: "doc_0000000000000001", threadId: "ada-chat", title: "Launch brief", seq: 4, blockCount: 6, createdBy: { kind: "bot", id: "mira" }, createdAt: NOW - 86_400_000, updatedAt: NOW - 60_000 }];
    apps = [{ ...PAGE, title: "Launch brief", threadId: "ada-chat", copyOf: { kind: "document", id: "doc_0000000000000001" } }];
    await show();
    expect(host.querySelectorAll("[data-draft-document]")).toHaveLength(0);
    const shared = card(PAGE.id);
    expect(shared.querySelector("[data-app-source]")!.textContent).toBe("Document");
    act(() => button(shared, "Open Launch brief beside its chat").click());
    expect(fixture.boardsOpened).toEqual([{ threadId: "ada-chat", documentId: "doc_0000000000000001" }]);
    act(() => button(shared, "Delete Launch brief").click());
    expect(dialog()!.textContent).toContain("The original stays in its chat.");
  });

  it("lists a whiteboard a bot made as a page as a Whiteboard, counted and filtered with the others", async () => {
    boards = [board("wb-1", "main", "Launch map")];
    pages = [{ ...draftPage("m-board", "Funnel sketch", 60_000), whiteboard: true }, draftPage("m-deck", "Pitch slides", 120_000)];
    await show();
    const made = host.querySelector<HTMLElement>('[data-draft-page="m-board"]')!;
    expect(made.textContent).toContain("Whiteboard");
    expect(made.textContent).not.toContain("App");
    expect(host.querySelector('[data-draft-filter="whiteboards"]')?.textContent).toBe("Whiteboards (2)");
    expect(host.querySelector('[data-draft-filter="apps"]')?.textContent).toBe("Apps (1)");
    act(() => host.querySelector<HTMLButtonElement>('[data-draft-filter="whiteboards"]')!.click());
    expect(host.querySelectorAll("[data-draft-board], [data-draft-page]")).toHaveLength(2);
    expect(host.querySelector('[data-draft-page="m-deck"]')).toBeNull();
  });

  it("lists a page that is online once, as an Estate and not as a draft too", async () => {
    pages = [
      { ...draftPage("m-online", "Sales map", 60_000), whiteboard: true, publishedUrl: PAGE.url },
      { ...draftPage("m-elsewhere", "Old map", 60_000), whiteboard: true, publishedUrl: "https://not-listed.seira.page/" },
    ];
    await show();
    expect([...host.querySelectorAll("[data-draft-page]")].map((one) => one.getAttribute("data-draft-page"))).toEqual(["m-elsewhere"]);
  });

  it("offers no Show in chat for a page whose bot is gone", async () => {
    pages = [draftPage("m-gone", "Old page", 60_000, { botId: "gone" }, "Gone")];
    await show();
    expect(host.querySelector('[data-draft-page="m-gone"]')!.querySelectorAll("button")).toHaveLength(0);
  });

  it("still lists what is online when whiteboards can't be read", async () => {
    const real = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/whiteboards?recent=1") throw new FakeApiError("unavailable", 503);
      return real(path, init);
    });
    await show();
    expect(host.querySelectorAll("[data-published-app]")).toHaveLength(4);
    expect(host.querySelector("[data-estates-drafts]")).toBeNull();
  });
});
