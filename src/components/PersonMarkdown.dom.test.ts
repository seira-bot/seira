// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: original.initialState, dispatch: vi.fn() }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));

const { PersonMarkdown } = await import("./PersonMarkdown");
const { ThreadRefsContext } = await import("./ThreadRefs");
const { ChatView } = await import("./ChatView");
const { GroupView } = await import("./GroupView");

const FORMATTED = [
  "**bold** _italic_ `npm test` [docs](https://example.com/a)", "- one", "- two", "> quoted", "```ts", "const a = 1;", "```",
  "snake_case_name 2*3*4 #994 <b>raw</b> C:\\Users\\me ![pic](https://example.com/x.png)", "  indented",
].join("\n");

const said: Message = { id: "u", role: "user", kind: "text", at: 1, text: FORMATTED };
const bot: Bot = {
  id: "bot", threadId: "thread", name: "Sample", title: "", description: "", color: "yellow", notifications: true, unread: false, busy: false,
  messages: [said], modelSelection: { instanceId: "test", model: "fake" },
};
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [], defaultResponder: { kind: "mentions" },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [said],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a person's formatted message", () => {
  it.each([
    ["a bot chat", () => createElement(ChatView, { bot })],
    ["a room", () => createElement(GroupView, { group: room, bots: [] as Bot[] } as never)],
  ])("is drawn in %s", async (_where, view) => {
    await act(async () => root.render(view()));
    const bubble = host.querySelector<HTMLElement>('[data-look="user-bubble"]')!;
    expect(bubble.querySelector("strong")?.textContent).toBe("bold");
    expect(bubble.querySelector("em")?.textContent).toBe("italic");
    expect(bubble.querySelector("code")?.textContent).toBe("npm test");
    expect(bubble.querySelector('a[href="https://example.com/a"]')?.textContent).toBe("docs");
    expect([...bubble.querySelectorAll("ul > li")].map((node) => node.textContent?.trim())).toEqual(["one", "two"]);
    expect(bubble.querySelector("blockquote")?.textContent).toBe("quoted");
    expect(bubble.querySelector("pre")?.textContent).toContain("const a = 1;");
    expect(bubble.querySelector("img, b")).toBeNull();
    expect(bubble.textContent).toContain("snake_case_name 2*3*4 #994 <b>raw</b> C:\\Users\\me ![pic](https://example.com/x.png)\n  indented");
  });
});

const html = (text: string, props: Partial<Parameters<typeof PersonMarkdown>[0]> = {}) => renderToStaticMarkup(createElement(PersonMarkdown, { text, ...props }));

describe("PersonMarkdown", () => {
  it("adds nothing around a message without a format", () => {
    expect(html("one\n  two 2*3*4")).toBe("one\n  two 2*3*4");
  });

  it("marks a mention inside and beside a format, and not in code", () => {
    const out = html("@Ada **ask @Kai** `@Ada`", { peers: [{ name: "Ada" }, { name: "Kai" }] });
    expect(out.match(/mention-highlight/g)).toHaveLength(2);
    expect(out).toMatch(/<strong[^>]*>ask <span class="mention-highlight">@Kai<\/span><\/strong>/);
  });

  it("opens an address written as code, and copies other code", () => {
    const out = html("`https://example.com/a` and `curl https://example.com/b`");
    expect(out.match(/<a /g)).toHaveLength(1);
    expect(out).toMatch(/<a [^>]*href="https:\/\/example\.com\/a"[^>]*><code/);
    expect(out).toMatch(/<code[^>]*role="button"[^>]*>curl /);
  });

  it("shows whom a room message reaches once, at its end", () => {
    const peers = [{ id: "a", name: "Ada" }, { id: "k", name: "Kai" }];
    for (const text of ["@room please **read** this and @room reply", "@room\n- one\n- @room two"]) {
      const out = html(text, { peers, everyone: "room" });
      expect(out.match(/inline-flex align-middle/g)).toHaveLength(1);
      expect(out.indexOf("inline-flex align-middle")).toBeGreaterThan(out.lastIndexOf(text.includes("reply") ? "reply" : "two"));
    }
  });

  it("links a thread whose title has marks", () => {
    const threads = [{ botId: "b", botName: "Ada", threadId: "0b0e6a52-0000-4000-8000-000000000000", title: "The *big* plan" }];
    const out = renderToStaticMarkup(createElement(ThreadRefsContext.Provider, { value: { threads } }, createElement(PersonMarkdown, { text: "see #The *big* plan **now**" })));
    expect(out).toMatch(/<button[^>]*data-thread-link[^>]*>#The \*big\* plan<\/button> <strong/);
  });

  it("separates blocks for search and quoting", async () => {
    await act(async () => root.render(createElement(PersonMarkdown, { text: "one\n- two\n- three\nfour" })));
    expect(host.textContent!.split(/\s+/)).toEqual(["one", "two", "three", "four"]);
  });
});
