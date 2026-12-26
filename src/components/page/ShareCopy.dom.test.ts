// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SharedCopy, ShareState } from "../../../shared/shared-copy";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  admin: true as boolean | null, offered: undefined as boolean | undefined, opened: [] as string[], dispatch: vi.fn(), changed: vi.fn(),
  answer: (_method: string, _path: string, _body: Record<string, unknown>): unknown => null,
}));
class FakeApiError extends Error {
  status: number; body?: Record<string, unknown>;
  constructor(status: number, body: Record<string, unknown>) { super(String(body.error)); this.status = status; this.body = body; }
}
const api = async (path: string, init?: { method?: string; body?: string }) => fixture.answer(init?.method ?? "GET", path, JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
vi.mock("@/state/store", () => ({ api, ApiError: FakeApiError, useStore: () => ({ state: { config: fixture.offered === undefined ? {} : { pages: { offered: fixture.offered } } }, dispatch: fixture.dispatch }) }));
vi.mock("@/state/api", () => ({ api, ApiError: FakeApiError }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/app-links", () => ({ openExternalLink: async (url: string) => { fixture.opened.push(url); } }));

const { ShareCopy } = await import("./ShareCopy");
const { PageBar } = await import("./PageBar");

const DOC = "doc_0123456789abcdef", PATH = `/api/documents/${DOC}/share`, URL_ONE = "https://page0000000000000000000001.seira.page/";
const copy = (more: Partial<SharedCopy> = {}): SharedCopy => ({ pageId: "page0000000000000000000001", url: URL_ONE, seq: 3, sharedAt: Date.now(), access: "link", ...more });

let host: HTMLElement, root: Root, state: ShareState, posts: Array<{ path: string; body: Record<string, unknown> }>, publish: (body: Record<string, unknown>) => unknown;
beforeEach(() => {
  Object.assign(fixture, { admin: true, offered: undefined, opened: [] });
  fixture.dispatch.mockReset();
  fixture.changed.mockReset();
  state = { copy: null, choices: ["link"] };
  posts = [];
  publish = (body) => { state = { ...state, copy: copy({ seq: body.seq as number }) }; return state; };
  fixture.answer = (method, path, body) => {
    if (method === "POST") posts.push({ path, body });
    if (path === PATH) return method === "GET" ? state : publish(body);
    if (path.endsWith("/unpublish")) { state = { ...state, copy: null }; return { ok: true }; }
    throw new Error(`unexpected ${method} ${path}`);
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); delete window.ogb; });

const show = (seq = 3) => act(async () => root.render(createElement(ShareCopy, { origin: { kind: "document", id: DOC }, title: "Brief", seq, onChange: fixture.changed })));
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"]');
const button = (name: string, within: ParentNode = document.body) => [...within.querySelectorAll("button")].find((one) => one.textContent === name || one.getAttribute("aria-label") === name);
const click = (name: string) => act(async () => { button(name)!.click(); });
const open = async (seq?: number) => { await show(seq); await click("Share"); };

describe("Share on a document or a sheet", () => {
  it("is there only for someone who can publish from here", async () => {
    for (const [admin, offered] of [[false, undefined], [null, undefined], [true, false]] as const) {
      Object.assign(fixture, { admin, offered });
      await show();
      expect(host.innerHTML, `${admin} ${offered}`).toBe("");
    }
  });

  it("says who can open the copy before it makes a link, then shows the link, and tells the page around it once closed", async () => {
    await open();
    expect(dialog()!.textContent).toContain("Anyone with the link");
    expect(posts).toEqual([]);
    await click("Create link");
    expect(posts).toEqual([{ path: PATH, body: { seq: 3 } }]);
    expect(dialog()!.querySelector("a")!.getAttribute("href")).toBe(URL_ONE);
    expect(dialog()!.textContent).toContain("The copy is up to date.");
    await click("Open");
    expect(fixture.opened).toEqual([URL_ONE]);
    expect(fixture.changed).not.toHaveBeenCalled();
    await click("Close");
    expect(dialog()).toBeNull();
    expect(fixture.changed).toHaveBeenCalledTimes(1);
  });

  it("says when the original changed since, updates that same link, and takes it down", async () => {
    state = { copy: copy(), choices: ["link"] };
    await open(5);
    expect(dialog()!.textContent).toContain("Changed since you shared it.");
    await click("Update link");
    expect(posts).toEqual([{ path: PATH, body: { seq: 5, pageId: copy().pageId } }]);
    expect(dialog()!.textContent).toContain("The copy is up to date.");
    await click("Unpublish");
    expect(posts.at(-1)!.path).toBe(`/api/published-pages/${copy().pageId}/unpublish`);
    expect(dialog()!.querySelector("a")).toBeNull();
    expect(button("Create link")).toBeDefined();
  });

  it("offers a choice of who can open it only when there is one, and never names an access that isn't known", async () => {
    state = { copy: null, choices: ["link", "invited"] };
    publish = () => { state = { ...state, copy: copy({ access: "unknown", shareUrl: "https://cloud.example.test/e/share?page=x" }) }; return state; };
    await open();
    const select = dialog()!.querySelector("select")!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Anyone with the link", "Only people you invite"]);
    await act(async () => { select.value = "invited"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click("Create link");
    expect(posts[0]!.body).toEqual({ seq: 3, access: "invited" });
    expect(dialog()!.textContent).not.toMatch(/Anyone with the link|Only people you invite/);
    await click("Choose who can open it");
    expect(fixture.opened).toEqual(["https://cloud.example.test/e/share?page=x"]);
  });

  it("says that rows a filter hides are in the copy, only while there is a filter", async () => {
    await open();
    expect(dialog()!.textContent).not.toContain("filter");
    await click("Close");
    await act(async () => root.render(createElement(ShareCopy, { origin: { kind: "sheet", id: "sht_0123456789abcdef" }, title: "Costs", seq: 3, filtered: true })));
    fixture.answer = () => state;
    await click("Share");
    expect(dialog()!.textContent).toContain("The rows that your filter hides are in the copy too.");
  });

  it("says what was hidden, and that not every password can be found", async () => {
    const check = "Not every password can be found, so check the copy before you send the link.";
    await open();
    publish = () => ({ ...state, copy: copy({}), masked: true });
    await click("Create link");
    expect(dialog()!.textContent).toContain(`Text that looked like a password or key is hidden in the copy. ${check}`);
    publish = () => ({ ...state, copy: copy({}), masked: true, cut: true });
    await click("Update link");
    expect(dialog()!.textContent).toContain(`all text after that key is hidden too. ${check}`);
    publish = () => ({ ...state, copy: copy({}), check: true });
    await click("Update link");
    expect(dialog()!.textContent).toContain(check);
    expect(dialog()!.textContent).not.toContain("is hidden");
    publish = () => ({ ...state, copy: copy({}) });
    await click("Update link");
    expect(dialog()!.textContent).not.toContain(check);
  });

  it("says why it made no link, in words of its own, with the way to sign in", async () => {
    window.ogb = { cloudAccount: {} } as unknown as typeof window.ogb;
    await open();
    publish = () => { throw new FakeApiError(409, { error: "server words", code: "copy_changed" }); };
    await click("Create link");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBe("It changed while you were sharing it. Look at it again, then share it.");
    publish = () => { throw new FakeApiError(403, { error: "Sign in first.", reason: "sign_in" }); };
    await click("Create link");
    expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain("Sign in first.");
    await act(async () => { button("Sign in", dialog()!)!.click(); });
    expect(dialog()).toBeNull();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "account" });
  });

  it("keeps a link whose upload got no answer in view, so it can be taken down", async () => {
    await open();
    publish = () => {
      state = { ...state, copy: copy({ uncertain: true }) };
      throw new FakeApiError(503, { error: "x may be live", reason: "unavailable", card: { state: "live", title: "Brief", uncertain: true } });
    };
    await click("Create link");
    expect(dialog()!.textContent).toContain("This page may be live. Unpublish it to remove it.");
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    expect(button("Unpublish")).toBeDefined();
  });

  it("can be tried again when the server doesn't answer, and publishes nothing blind", async () => {
    const answer = fixture.answer;
    fixture.answer = () => { throw new TypeError("offline"); };
    await open();
    expect(dialog()!.textContent).toContain("Sharing couldn't be reached.");
    expect(button("Create link")).toBeUndefined();
    fixture.answer = answer;
    await click("Try again");
    expect(button("Create link")).toBeDefined();
  });
});

it("says, before a document is deleted, that its shared copy stays online", async () => {
  const bar = () => act(async () => root.render(createElement(PageBar, { threadId: "t", kind: "document", id: DOC, title: "Brief", onRename: () => {}, onClose: () => {} })));
  const ask = async () => { await bar(); await click("Brief, show other pages"); await click("Delete"); return document.body.querySelector('[role="alertdialog"]')!.textContent; };
  const others = fixture.answer;
  fixture.answer = (method, path, body) => (path === PATH ? others(method, path, body) : { documents: [], sheets: [], whiteboards: [], pages: [] });
  expect(await ask()).not.toContain("shared copy");
  await click("Cancel");
  state = { copy: copy(), choices: ["link"] };
  expect(await ask()).toContain("Its shared copy stays online until you delete it on Estates.");
});
