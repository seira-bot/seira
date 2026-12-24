import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, Message } from "@/state/store";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { state: null as Partial<AppState> | null, dispatch: vi.fn() };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: fixture.dispatch }),
  };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { GroupView } = await import("./GroupView");

afterEach(() => {
  fixture.state = null;
  vi.clearAllMocks();
});

const bot = (patch: Partial<Bot> = {}): Bot => ({
  id: "aleta", threadId: "t-aleta", name: "Aleta", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
  ...patch,
});

const group = (patch: Partial<Group> = {}): Group => ({
  id: "room", threadId: "room-thread", name: "Job search", memberIds: ["aleta"],
  defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1,
  messages: [],
  ...patch,
});

const render = (members: Bot[], g: Group) => {
  fixture.state = { bots: members };
  return renderToStaticMarkup(createElement(GroupView, { group: g }));
};

describe("GroupView: computer/browser session visibility", () => {
  it("loads a screenshot message through the image route, matching the 1:1 ChatView", () => {
    const markup = render([bot()], group({
      messages: [{ id: "shot", role: "bot", kind: "screen", hasImage: true, mime: "image/png", at: 1, from: { botId: "aleta", name: "Aleta", color: "green" } }] as Message[],
    }));
    expect(markup).toContain('src="/api/threads/room-thread/messages/shot/image"');
  });

  it("loads inline pixels through the image route too, never as a data URL", () => {
    const markup = render([bot()], group({
      messages: [{ id: "shot", role: "bot", kind: "screen", png: "PRIVATE_BASE64_PIXELS", mime: "image/png", at: 1, from: { botId: "aleta", name: "Aleta", color: "green" } }] as Message[],
    }));
    expect(markup).toContain('src="/api/threads/room-thread/messages/shot/image"');
    expect(markup).not.toContain("PRIVATE_BASE64_PIXELS");
  });

  it("drops a screen message with no image, same as ChatView", () => {
    const markup = render([bot()], group({
      messages: [{ id: "shot", role: "bot", kind: "screen", at: 1, from: { botId: "aleta", name: "Aleta", color: "green" } }] as Message[],
    }));
    expect(markup).not.toContain("/messages/shot/image");
  });

  it("marks a busy member working a concrete place (e.g. browser) with that place's icon", () => {
    const markup = render([bot({ busy: true, computer: "browser" })], group({ busyBotId: "aleta" }));
    expect(markup).toMatch(/width="9"[^>]*height="9"/);
  });

  it("gives the place badge an accessible label naming the place", () => {
    const markup = render([bot({ busy: true, computer: "browser" })], group({ busyBotId: "aleta" }));
    expect(markup).toContain('aria-label="Where this conversation works: Browser"');
  });

  it("falls back to the plain working dot when the busy member's place is Auto", () => {
    const markup = render([bot({ busy: true })], group({ busyBotId: "aleta" }));
    expect(markup).not.toMatch(/width="9"[^>]*height="9"/);
  });

  it("shows no place badge at all for an idle member", () => {
    const markup = render([bot({ computer: "browser" })], group({ busyBotId: null }));
    expect(markup).not.toMatch(/width="9"[^>]*height="9"/);
  });
});

describe("GroupView: the page pane", () => {
  it("gives a room the slot a chat opens documents and whiteboards in, sized above its composer", () => {
    const markup = render([bot()], group());
    expect(markup).toMatch(/<div data-page-pane-slot="true" class="contents" style="--page-pane-bottom:\d+px"><\/div>/);
  });

  const page = (patch: Partial<Message>) => render([bot()], group({
    messages: [{ id: "page", role: "bot", kind: "text", text: "Started “Plan”.", at: 1, from: { botId: "aleta", name: "Aleta", color: "green" }, ...patch }] as Message[],
  }));
  const open = /<button[^>]*>(?:(?!<\/button>).)*Open<\/button>/;

  it.each([
    ["document", { documentCard: { documentId: "d1", title: "Plan", seq: 1, added: 1, changed: 0, removed: 0 } }, 'data-document-card="d1"'],
    ["sheet", { sheetCard: { sheetId: "s1", title: "Plan", seq: 1, cells: 3, shape: 0 } }, 'data-sheet-card="s1"'],
    ["whiteboard", { whiteboardCard: { boardId: "w1", title: "Plan", page: "p1", seq: 1, writeId: "x1", added: 1, changed: 0, removed: 0 } }, 'data-whiteboard-card="w1"'],
  ])("draws a member's %s card with Open", (_name, patch, card) => {
    const markup = page(patch as Partial<Message>);
    expect(markup).toContain(card);
    expect(markup, "a full-width parent, so a long title is cut and Open stays on a phone's screen").toMatch(/<div class="w-full min-w-0"><div data-/);
    expect(markup).toMatch(open);
    expect(markup).toContain("Aleta");
  });

  it("draws a plain text message without a card", () => {
    const markup = page({});
    expect(markup).toContain("Started “Plan”.");
    expect(markup).not.toMatch(open);
  });
});

describe("GroupView: the transcript", () => {
  it("holds every row's positioned parts inside it, as ChatView does, so nothing in it can make the window scroll", () => {
    const markup = render([bot()], group());
    const transcript = markup.match(/class="(glass-scroller-content[^"]*)"[^>]*role="log"/)?.[1];
    expect(transcript?.split(" ")).toContain("relative");
  });
});
