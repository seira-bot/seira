// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ needs: [] as unknown[] }));
vi.mock("@/state/api", () => ({
  api: vi.fn(async (path: string) => {
    if (path === "/api/needs-you") return { items: server.needs };
    return { botId: null, threadId: null, rows: [], anchor: null };
  }),
}));
vi.mock("@/lib/chrome-rail", () => ({ useChromeRail: () => null, setChromeRailHidden: () => {}, sayFrameDrawn: () => {} }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: {} }, dispatch: () => {} }) }));
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: "mac-inset" }, ready: true }),
}));

import type { InboxRow, InboxView } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import { closeInbox, currentInboxPanel, setInboxSupport, setInboxView, settleInboxRow } from "@/state/inbox";
import { setNeedsYou } from "@/state/needs-you";
import { publishLiveFrame, publishMissedFrames } from "@/lib/live-events";
import { SidebarInboxRow } from "../SidebarInboxRow";
import { WindowFrameBar } from "../WindowFrameBar";
import { NeedsYouBadge } from "./needs-you-count";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = 1_000;
const news = (id: string): InboxRow => ({
  id, kind: "message", tab: "info", unread: true, at: AT, from: { name: "Noa", botId: "noa" },
  origin: { botId: "noa", threadId: "noa-main", title: "Noa", messageId: id }, text: "The report is ready.",
});
const approval: InboxRow = {
  ...news("ask"), kind: "ask", tab: "needs-you", origin: { botId: "noa", threadId: "noa-work", title: "Work", messageId: "ask" },
  card: { title: "Approval needed", subtitle: "Run: ls", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash", requestType: "permission" },
};
const view = (...rows: InboxRow[]): InboxView => ({ botId: null, threadId: null, rows, anchor: null });
const failedRun = (id: string): NeedsYouItem => ({ kind: "failed-run", id, at: AT, botId: "noa", routineId: "r", text: "Morning brief" });
const ask: NeedsYouItem = { kind: "question", id: "ask", at: AT, botId: "noa", threadId: "noa-work", text: "Run: ls" };

let root: Root, host: HTMLElement;
const setUnreadCount = vi.fn();
const mount = (changed = "1", large = false) => act(async () => {
  root.render(createElement(Fragment, null, createElement(NeedsYouBadge, { changed }), createElement(WindowFrameBar), createElement(SidebarInboxRow, { icons: false, large, running: false })));
});
const frame = () => host.querySelector<HTMLButtonElement>("[data-frame-inbox]");
const frameCount = () => host.querySelector("[data-frame-inbox-count]")?.textContent ?? "";
const rowCount = () => host.querySelector("[data-inbox-count]")?.textContent ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  document.title = "Seira";
  server.needs = [];
  setUnreadCount.mockClear();
});
afterEach(async () => {
  await act(async () => { await vi.runAllTimersAsync(); root.unmount(); });
  host.remove();
  closeInbox();
  setInboxView(null);
  setNeedsYou(null);
  delete (window as { ogb?: unknown }).ogb;
  vi.useRealTimers();
});

describe("the number of things that need the person", () => {
  it("is the same on the Inbox row, in the window's bar and in the tab title, and leaves unread news out", async () => {
    setInboxView(view(approval, news("n1"), news("n2")));
    setNeedsYou([ask, failedRun("f1")]);
    await mount();
    expect([rowCount(), frameCount(), document.title]).toEqual(["2", "2", "(2) Seira"]);
    expect(frame()!.getAttribute("aria-label")).toBe("Inbox, 2 waiting");
    await act(async () => { settleInboxRow(approval); });
    expect([rowCount(), frameCount(), document.title]).toEqual(["1", "1", "(1) Seira"]);
    await act(async () => { setNeedsYou([]); });
    expect([rowCount(), frameCount(), document.title]).toEqual(["", "", "Seira"]);
    expect(frame()!.getAttribute("aria-label")).toBe("Inbox");
  });

  it("is a number, not only a dot, on the row of the Simple sidebar too", async () => {
    setInboxView(view(approval, news("n1")));
    setNeedsYou([ask, failedRun("f1")]);
    await mount("1", true);
    expect([rowCount(), frameCount()]).toEqual(["2", "2"]);
  });

  it("goes to the desktop app's badge in place of the title, and clears it at zero", async () => {
    Object.assign(window, { ogb: { setUnreadCount } });
    await mount();
    expect(setUnreadCount.mock.calls, "nothing is known before the lists arrive").toEqual([[0]]);
    await act(async () => { setInboxView(view(approval, news("n1"))); setNeedsYou([ask, failedRun("f1"), failedRun("f2")]); });
    expect([rowCount(), frameCount()]).toEqual(["3", "3"]);
    expect(setUnreadCount).toHaveBeenLastCalledWith(3);
    expect(document.title).toBe("Seira");
    await act(async () => { setInboxView(view()); setNeedsYou([]); });
    expect(setUnreadCount).toHaveBeenLastCalledWith(0);
  });

  it.each(["todos", "routine.run", "missed frames"])("goes down after %s, with no change to a bot or the Inbox", async (kind) => {
    setInboxView(view());
    server.needs = [failedRun("f1")];
    await mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(document.title).toBe("(1) Seira");
    server.needs = [];
    await act(async () => {
      if (kind === "missed frames") publishMissedFrames();
      else publishLiveFrame({ kind } as Parameters<typeof publishLiveFrame>[0]);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect([rowCount(), document.title]).toEqual(["", "Seira"]);
  });

  it("is mounted once in the app, and follows the sign-ins of the AIs", () => {
    const app = readFileSync(join(process.cwd(), "src", "App.tsx"), "utf8");
    expect(app.match(/<NeedsYouBadge changed=\{needsYou\} \/>/g)).toHaveLength(1);
    expect(app).toMatch(/needsYou = needsYouVersion\([^)]*state\.instances\)/);
  });

  it("opens and closes the Inbox from the window's bar", async () => {
    setInboxView(view());
    await mount();
    await act(async () => { frame()!.click(); });
    expect(currentInboxPanel().open).toBe(true);
    expect(frame()!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { frame()!.click(); });
    expect(currentInboxPanel().open).toBe(false);
  });

  it("still follows what changes for someone without an Inbox, who gets no button", async () => {
    setInboxSupport("no");
    await mount("1");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(frame()).toBeNull();
    server.needs = [failedRun("f1")];
    await mount("2");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(document.title).toBe("(1) Seira");
  });
});
