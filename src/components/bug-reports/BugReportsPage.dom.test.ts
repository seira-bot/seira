// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { BugReportList, BugReportRow } from "../../../shared/bug-report-list";

const f = vi.hoisted(() => ({ list: vi.fn(), land: vi.fn(async () => {}), openThread: vi.fn(), dispatch: vi.fn(), panel: { current: null as null | Record<string, any> },
  state: { bots: [{ id: "scout", name: "Scout", threadId: "main", tasks: [{ threadId: "t2", title: "Pictures" }] }], groups: [{ id: "launch", name: "Launch", threadId: "room" }] } }));
vi.mock("@/lib/bug-offer", () => ({ fetchBugReports: f.list }));
vi.mock("@/lib/focus-message", () => ({ landOnSearchHit: f.land }));
vi.mock("@/lib/power", () => ({ showToast: vi.fn() }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: f.state, dispatch: f.dispatch }), openThread: f.openThread }));
vi.mock("../BugOffer", () => ({ BugDraftPanel: (props: Record<string, unknown>) => { f.panel.current = props; return createElement("div", { "data-panel": props.id }); } }));
const { BugReportsPage, reportChat, reportStateText } = await import("./BugReportsPage");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const AT = Date.UTC(2026, 11, 20, 12);
const row = (patch: Partial<BugReportRow>): BugReportRow => ({ id: "draft-0001", at: AT, title: "Pictures never load", threadId: "t2", messageId: "m1", state: "draft", ...patch });
const list = (...reports: BugReportRow[]): BugReportList => ({ reports, kept: { draftDays: 7, sentDays: 90 } });

let host: HTMLDivElement, root: Root | null = null;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve)); });
async function open() {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(BugReportsPage)); });
  await settle();
}
const button = (label: string) => [...host.querySelectorAll("button")].find((one) => one.textContent === label);
const click = async (label: string) => { expect(button(label), label).toBeTruthy(); await act(async () => { button(label)!.click(); }); await settle(); };

beforeEach(() => { setLocale("en"); vi.clearAllMocks(); f.panel.current = null; host = document.createElement("div"); document.body.append(host); });
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); });

describe("My reports", () => {
  it("says what became of each report in words the team's answer supports", () => {
    expect(reportStateText({ state: "draft" })).toBe("Not sent yet");
    expect(reportStateText({ state: "waiting" })).toBe("Waiting to send. It goes on its own.");
    expect(reportStateText({ state: "received" })).toBe("Received by the Seira team");
    expect(reportStateText({ state: "opened" })).toBe("Opened on GitHub");
    expect(reportStateText({ state: "fixed" })).toBe("Fixed, coming in an update");
    expect(reportStateText({ state: "fixed", fixedIn: "0.1.251" })).toBe("Fixed in 0.1.251, coming in your next update");
    expect(reportStateText({ state: "fixed", fixedIn: "0.1.251", running: true })).toBe("Fixed in 0.1.251");
  });

  it("shows each report's date, conversation, status and issue, and how long the list keeps it", async () => {
    f.list.mockResolvedValue(list(row({}), row({ id: "r2", state: "received", issue: 12, threadId: "room" })));
    await open();
    const rows = [...host.querySelectorAll("[data-bug-report-row]")];
    expect(rows.map((one) => one.getAttribute("data-bug-report-row"))).toEqual(["draft", "received"]);
    expect(rows[0]!.textContent).toContain("Dec 20, 2026");
    expect(rows[0]!.textContent).toContain("Scout · Pictures");
    expect(rows[1]!.textContent).toContain("Launch");
    expect(rows[1]!.querySelector("a")?.getAttribute("href")).toBe("https://github.com/seira-bot/seira/issues/12");
    expect(rows[1]!.textContent).not.toContain("Review report");
    expect(host.textContent).toContain("deleted after 7 days");
    expect(host.textContent).toContain("up to 90 days");
  });

  it("opens the draft in place, and reads the list again once it is sent or put away", async () => {
    f.list.mockResolvedValueOnce(list(row({}))).mockResolvedValue(list(row({ state: "received" })));
    await open();
    expect(host.querySelector("[data-panel]")).toBeNull();
    await click("Review report");
    expect(host.querySelector("[data-panel]")?.getAttribute("data-panel")).toBe("draft-0001");
    expect(f.list).toHaveBeenCalledTimes(1);
    await act(async () => { f.panel.current!.onSettled(); f.panel.current!.onClose(); });
    await settle();
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(host.querySelector("[data-panel]")).toBeNull();
    expect(host.querySelector("[data-bug-report-row]")?.getAttribute("data-bug-report-row")).toBe("received");
  });

  it("opens the original message, on its own branch when it is not on the one shown", async () => {
    f.list.mockResolvedValue(list(row({ otherBranch: true })));
    await open();
    await click("Open message");
    expect(f.land).toHaveBeenCalledWith(expect.objectContaining({ botId: "scout", threadId: "t2", messageId: "m1", onActivePath: false }), f.state, f.dispatch, true);
  });

  it("opens the conversation when the report has no message, and offers nothing when the conversation is not here", async () => {
    f.list.mockResolvedValue(list(row({ messageId: undefined, threadId: "room" }), row({ id: "r2", threadId: "elsewhere", state: "received" })));
    await open();
    expect(host.querySelectorAll("[data-bug-report-row]")[1]!.querySelector("button")).toBeNull();
    await click("Open conversation");
    expect(f.openThread).toHaveBeenCalledWith(f.dispatch, { botId: "launch", threadId: "room" }, f.state, true);
    expect(reportChat("elsewhere", f.state as never)).toBeNull();
  });

  it("says how to report a problem when there is none, and offers another try when the list fails", async () => {
    f.list.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(list());
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded");
    await click("Try again");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain("You have no reports.");
    expect(host.textContent).toContain("@devs");
  });
});
