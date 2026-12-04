// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { BriefingCard, BriefingView } from "../../../shared/briefing";

const api = vi.hoisted(() => ({ load: vi.fn(), send: vi.fn() }));
vi.mock("./briefing-api", () => ({ loadBriefing: api.load, sendCardAction: api.send }));
const dispatch = vi.fn();
const appState = { bots: [{ id: "chief", threadId: "chief-main", name: "Chief", tasks: [{ threadId: "chief-main" }, { threadId: "draft-1" }] }], groups: [], selectedId: "chief" };
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), useStore: () => ({ state: appState, dispatch }) }));
vi.mock("../seira-character/SeiraCharacter", () => ({ SeiraCharacter: () => null }));
const pageOpen = vi.fn();
vi.mock("@/lib/page-open", () => ({ usePageOpener: () => pageOpen }));

const { BriefingDeckHost } = await import("./BriefingDeck");
const { closeBriefingDeck, openBriefingDeck } = await import("./briefing-deck-state");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mail = (id: string, over: Partial<BriefingCard> = {}): BriefingCard => ({ id, kind: "email", title: `Mail ${id}`, text: `Body ${id}`, why: "Waiting on your reply", swipe: "act", accept: "Draft a reply", at: Date.UTC(2026, 11, 3, 2), ...over });
const view = (cards: BriefingCard[], over: Partial<BriefingView> = {}): BriefingView => ({ day: "2026-12-03", summary: ["2 emails wait"], cards, rhythmDaysLeft: 0, home: { botId: "chief", threadId: "chief-main" }, ...over });

let host: HTMLDivElement;
let root: Root;
const dialog = () => host.querySelector<HTMLElement>("[data-briefing-deck]");
const card = () => host.querySelector<HTMLElement>("[data-deck-card]");
const buttons = (selector: string) => host.querySelector<HTMLButtonElement>(selector);
const click = (element: Element | null) => act(async () => { (element as HTMLElement).click(); });
const mount = async (v: BriefingView) => {
  api.load.mockResolvedValue(v);
  await act(async () => { openBriefingDeck(); });
};
const pointer = (name: string, x: number) => act(async () => { card()!.dispatchEvent(new MouseEvent(name, { bubbles: true, clientX: x })); });
const key = (name: string) => act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const reducedMotion = (on: boolean) => {
  window.matchMedia = ((query: string) => ({ matches: on && query.includes("reduce"), media: query, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia;
};

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  api.send.mockResolvedValue({ ok: true });
  reducedMotion(false);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 400, height: 200, x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 200, toJSON: () => ({}) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(createElement(BriefingDeckHost)));
});
afterEach(async () => {
  act(() => closeBriefingDeck());
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the morning deck", () => {
  it("AC-26 opens as a dialog with one card at a time, the day and the summary", async () => {
    await mount(view([mail("a"), mail("b")]));
    expect(dialog()?.getAttribute("role")).toBe("dialog");
    expect(host.querySelectorAll("[data-deck-card]")).toHaveLength(1);
    expect(card()!.textContent).toContain("Mail a");
    expect(card()!.textContent).toContain("Waiting on your reply");
    expect(host.textContent).toContain(t("briefing.title"));
    expect(host.textContent).toContain("Thursday, December 3");
    expect(host.querySelector("[data-briefing-summary]")!.textContent).toBe("2 emails wait");
    expect(api.load).toHaveBeenCalledOnce();
  });

  it("shows a card's words as plain text, left to the reader's direction", async () => {
    await mount(view([mail("a", { title: "<b>Pay now</b>", text: "<img src=x onerror=alert(1)>" })]));
    expect(card()!.querySelector("b, img")).toBeNull();
    expect(card()!.textContent).toContain("<b>Pay now</b>");
    expect(card()!.querySelector("h3")!.getAttribute("dir")).toBe("auto");
  });

  it("AC-28 gives each card Skip, Later and the main button, and the keys do the same", async () => {
    await mount(view([mail("a"), mail("b"), mail("c"), mail("d")]));
    expect(buttons("[data-deck-skip]")!.textContent).toBe("Skip");
    expect(buttons("[data-deck-later]")!.textContent).toBe("Later");
    expect(buttons("[data-deck-main]")!.textContent).toBe("Draft a reply");
    await key("ArrowLeft");
    expect(api.send).toHaveBeenLastCalledWith("a", "skip");
    expect(card()!.textContent).toContain("Mail b");
    await key("ArrowDown");
    expect(api.send).toHaveBeenLastCalledWith("b", "later");
    await key("ArrowRight");
    expect(api.send).toHaveBeenLastCalledWith("c", "accept");
    await click(buttons("[data-deck-skip]"));
    expect(api.send).toHaveBeenLastCalledWith("d", "skip");
  });

  it("labels the main button Open for a card that only opens, and never sends accept for it", async () => {
    await mount(view([{ id: "q", kind: "question", title: "Pick one", text: "", swipe: "open", open: { botId: "chief", threadId: "chief-main" } }]));
    expect(buttons("[data-deck-main]")!.textContent).toBe("Open");
    await click(buttons("[data-deck-main]"));
    expect(api.send).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("opens an https page of an open card and moves on", async () => {
    await mount(view([mail("m", { swipe: "open", accept: undefined, open: { url: "https://mail.example.com/1" } }), mail("n")]));
    await click(buttons("[data-deck-main]"));
    expect(pageOpen).toHaveBeenCalledWith("https://mail.example.com/1");
    expect(api.send).not.toHaveBeenCalled();
    expect(card()!.textContent).toContain("Mail n");
  });

  it("AC-27 runs the main action after a drag past 35% to the right, and Skip to the left", async () => {
    await mount(view([mail("a"), mail("b")]));
    await pointer("pointerdown", 100);
    await pointer("pointermove", 260);
    expect(host.querySelector("[data-deck-hint='main']")).not.toBeNull();
    expect(card()!.style.transform).toContain("translateX(160px)");
    await pointer("pointerup", 260);
    expect(api.send).toHaveBeenCalledWith("a", "accept");
    await pointer("pointerdown", 300);
    await pointer("pointermove", 100);
    expect(host.querySelector("[data-deck-hint='skip']")).not.toBeNull();
    await pointer("pointerup", 100);
    expect(api.send).toHaveBeenLastCalledWith("b", "skip");
  });

  it("returns the card to the middle when a drag stops short", async () => {
    await mount(view([mail("a")]));
    await pointer("pointerdown", 100);
    await pointer("pointermove", 200);
    await pointer("pointerup", 200);
    expect(api.send).not.toHaveBeenCalled();
    expect(card()!.style.transform).toBe("");
    expect(host.querySelector("[data-deck-hint]")).toBeNull();
  });

  it("AC-29 offers Undo for 30 seconds after Skip or Later, in a status region, and Undo puts the card back", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await mount(view([mail("a"), mail("b")]));
    await click(buttons("[data-deck-later]"));
    const status = host.querySelector("[role='status']")!;
    expect(status.querySelector("[data-deck-undo]")!.textContent).toContain(t("briefing.deferred"));
    await act(async () => { vi.advanceTimersByTime(29_000); });
    expect(status.querySelector("[data-deck-undo]")).not.toBeNull();
    await click(status.querySelector("[data-deck-undo] button"));
    expect(api.send).toHaveBeenLastCalledWith("a", "undo");
    expect(card()!.textContent).toContain("Mail a");
    expect(status.querySelector("[data-deck-undo]")).toBeNull();
    await click(buttons("[data-deck-skip]"));
    expect(status.querySelector("[data-deck-undo]")!.textContent).toContain(t("briefing.skipped"));
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(status.querySelector("[data-deck-undo]")).toBeNull();
  });

  it("puts the card back and says so when a skip did not go through", async () => {
    await mount(view([mail("a")]));
    api.send.mockRejectedValueOnce(new Error("offline"));
    await click(buttons("[data-deck-skip]"));
    expect(card()!.textContent).toContain("Mail a");
    expect(host.querySelector("[role='alert']")!.textContent).toBe(t("briefing.actionFailed"));
    expect(host.querySelector("[data-deck-undo]")).toBeNull();
  });

  it("opens the chat an accepted card names and closes the deck", async () => {
    api.send.mockResolvedValue({ ok: true, open: { botId: "chief", threadId: "draft-1" } });
    await mount(view([mail("a")]));
    await click(buttons("[data-deck-main]"));
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "chief", threadId: "draft-1" });
    expect(dialog()).toBeNull();
  });

  it("keeps the card when the main action is refused", async () => {
    api.send.mockResolvedValue({ ok: false });
    await mount(view([mail("a")]));
    await click(buttons("[data-deck-main]"));
    expect(card()!.textContent).toContain("Mail a");
    expect(host.querySelector("[role='alert']")).not.toBeNull();
  });

  it("ends with one line and a way into the brief", async () => {
    await mount(view([mail("a")]));
    await click(buttons("[data-deck-skip]"));
    const done = host.querySelector("[data-deck-done]")!;
    expect(done.textContent).toContain(t("briefing.caughtUp"));
    await click(done.querySelector("button"));
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "chief", threadId: "chief-main" });
    expect(dialog()).toBeNull();
  });

  it("says so, with a retry, when the deck cannot load", async () => {
    api.load.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { openBriefingDeck(); });
    expect(host.querySelector("[role='alert']")!.textContent).toContain(t("briefing.loadFailed"));
    api.load.mockResolvedValue(view([mail("a")]));
    await click(host.querySelector("[role='alert'] button"));
    expect(card()!.textContent).toContain("Mail a");
  });

  it("keeps the keys working after Skip is pressed on the last card: focus moves to the dialog, then Escape closes it", async () => {
    await mount(view([mail("a")]));
    buttons("[data-deck-skip]")!.focus();
    await click(buttons("[data-deck-skip]"));
    expect(host.querySelector("[data-deck-done]")).not.toBeNull();
    expect(document.activeElement).toBe(dialog());
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(dialog()).toBeNull();
  });

  it("moves focus to the dialog after Undo too", async () => {
    await mount(view([mail("a"), mail("b")]));
    await click(buttons("[data-deck-skip]"));
    const undo = host.querySelector<HTMLButtonElement>("[data-deck-undo] button")!;
    undo.focus();
    await click(undo);
    expect(document.activeElement).toBe(dialog());
  });

  it("closes on Escape and on the close button", async () => {
    await mount(view([mail("a")]));
    await key("Escape");
    expect(dialog()).toBeNull();
    await mount(view([mail("a")]));
    await click(host.querySelector(`[aria-label="${t("common.close")}"]`));
    expect(dialog()).toBeNull();
  });

  it("AC-30 moves cards with no animation while reduced motion is on, and animates otherwise", async () => {
    reducedMotion(true);
    await mount(view([mail("a")]));
    expect(card()!.dataset.deckMotion).toBe("none");
    expect(card()!.className).not.toContain("animate-msg-in");
    expect(card()!.style.transition).toBe("none");
    await act(async () => closeBriefingDeck());
    reducedMotion(false);
    await mount(view([mail("a")]));
    expect(card()!.dataset.deckMotion).toBe("on");
    expect(card()!.className).toContain("animate-msg-in motion-reduce:animate-none");
    expect(card()!.style.transition).toContain("200ms");
  });
});
