// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeskStripRow } from "@/components/DeskStripRow";
import { setLocale } from "@/lib/i18n";
import { DESK_STRIP_LIMITS, type DeskStripState } from "../../shared/desk-strip";
import { validStripFeed } from "../../electron/desk-strip-model.mjs";
import { BotEditorStore, initialState, type AppState, type Bot } from "./store";
import { buildDeskStripFeed, useDeskStrip } from "./use-desk-strip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, extra: Partial<Bot> = {}) => ({
  id, threadId: `t-${id}`, name: id, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, pinned: true, tasks: [],
  messages: [{ id: "m1", role: "bot", text: "the secret plan", at: 1 }], modelSelection: { instanceId: "test", model: "m" }, ...extra,
} as unknown as Bot);

let saved: DeskStripState, root: Root, host: HTMLElement;
const listeners = new Set<(state: DeskStripState) => void>();
const changed = (state: DeskStripState) => { for (const listener of listeners) listener(state); };
const feed = vi.fn();
const set = vi.fn(async (on: boolean) => { saved = { ...saved, on }; changed(saved); return saved; });
function Probe({ bots }: { bots: Bot[] }) { useDeskStrip(bots); return createElement(DeskStripRow); }
const mount = (bots: Bot[]) => act(async () => {
  const value = { state: { ...initialState, bots } as AppState, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  root.render(createElement(BotEditorStore, { value: value as never, children: createElement(Probe, { bots }) }));
});
const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]');

beforeEach(() => {
  vi.useFakeTimers();
  setLocale("en");
  saved = { on: false, supported: true };
  feed.mockClear(); set.mockClear();
  Object.assign(window, { ogb: { deskStrip: { feed, set, state: async () => saved, onChange: (cb: (state: DeskStripState) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } } } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.useRealTimers();
});

describe("the strip of pinned bots above other apps", () => {
  it("is off by default and sends nothing until the person turns it on", async () => {
    await mount([bot("ada"), bot("ben", { pinned: false })]);
    await wait();
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    expect(feed).not.toHaveBeenCalled();
    await act(async () => { toggle()!.click(); });
    await wait();
    expect(set).toHaveBeenCalledWith(true);
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    expect(feed).toHaveBeenCalledOnce();
    expect(feed.mock.calls[0]![0].bots.map((entry: { botId: string }) => entry.botId)).toEqual(["ada"]);
  });

  it("follows the strip's own hide button, and sends the bots again when it is turned back on", async () => {
    saved = { on: true, supported: true };
    await mount([bot("ada")]);
    await wait();
    expect(feed).toHaveBeenCalledTimes(1);
    await act(async () => { changed({ on: false, supported: true }); });
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
    await act(async () => { changed({ on: true, supported: true }); });
    await wait();
    expect(feed).toHaveBeenCalledTimes(2);
  });

  it("sends the same bots again when the desktop app says its state once more, because it has none", async () => {
    saved = { on: true, supported: true };
    await mount([bot("ada")]);
    await wait();
    await act(async () => { changed({ on: true, supported: true }); });
    await wait();
    expect(feed).toHaveBeenCalledTimes(2);
    expect(feed.mock.calls[1]).toEqual(feed.mock.calls[0]);
  });

  it("says why it cannot be turned on where a window cannot stay above others", async () => {
    saved = { on: false, supported: false };
    await mount([bot("ada")]);
    expect(toggle()?.disabled).toBe(true);
    expect(host.textContent).toContain("Wayland");
  });

  it("has no switch in a browser or an older app", async () => {
    delete (window as { ogb?: unknown }).ogb;
    await mount([bot("ada")]);
    expect(toggle()).toBeNull();
  });

  it("holds names and marks, never a message, and the desktop app accepts it whole", () => {
    const sent = buildDeskStripFeed([bot("ada", { busy: true, unread: true }), bot("n".repeat(20), { name: "\u{1F916}".repeat(200) })], {});
    expect(JSON.stringify(sent)).not.toContain("secret plan");
    expect(sent.bots[0]).toMatchObject({ botId: "ada", threadId: "t-ada", state: "working", unread: true });
    expect(validStripFeed(sent)).toEqual(sent);
    expect(buildDeskStripFeed(Array.from({ length: 60 }, (_, i) => bot(`b${i}`)), {}).bots).toHaveLength(DESK_STRIP_LIMITS.bots);
  });
});
