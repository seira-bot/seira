import { Window, type HTMLElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CdpSession } from "./connection.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import { openHumanChecks, WIDGET_WAITS } from "./human-checks.ts";

const TURNSTILE = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0";

interface Widget { id: string; url?: string; waits?: () => boolean | Promise<boolean> }

function pageWith(widgets: Widget[]) {
  const session = {
    send: async (method: string, params: { frameId?: string; backendNodeId?: number; objectId?: string }) => {
      if (method === "DOM.getFrameOwner") return { backendNodeId: widgets.findIndex((widget) => widget.id === params.frameId) };
      if (method === "DOM.resolveNode") return { object: { objectId: String(params.backendNodeId) } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "boolean", value: await widgets[Number(params.objectId)]!.waits!() } };
      return {};
    },
  } as unknown as CdpSession;
  const main: FrameRecord = { id: "main", parentId: null, session, url: "https://shop.example/", loaderId: "L" };
  const all = [main, ...widgets.map((widget) => ({ ...main, id: widget.id, parentId: "main", url: widget.url ?? TURNSTILE }))];
  return {
    all: () => all,
    get: (id: string) => all.find((frame) => frame.id === id),
    inWorld: (_frameId: string, work: (session: CdpSession, contextId: number) => Promise<unknown>) => work(session, 1),
  } as unknown as FrameTree;
}

async function checked(frames: FrameTree, stopped = () => false): Promise<{ kinds: string[] | null; tookMs: number }> {
  const from = Date.now();
  let tookMs = 0;
  const checks = openHumanChecks(frames, 5_000, stopped).then((found) => { tookMs = Date.now() - from; return found; });
  await vi.advanceTimersByTimeAsync(20_000);
  return { kinds: (await checks)?.map((check) => check.kind) ?? null, tookMs };
}

describe("human checks that wait for a person", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("leaves out a widget that needs nobody, at once, and keeps the other checks", async () => {
    const frames = pageWith([{ id: "a", waits: () => false }, { id: "b", url: "https://www.google.com/recaptcha/api2/anchor?k=1" }]);
    expect(await checked(frames)).toEqual({ kinds: ["reCAPTCHA"], tookMs: 0 });
  });

  it("gives a widget time to pass on its own", async () => {
    const start = Date.now();
    const { kinds, tookMs } = await checked(pageWith([{ id: "a", waits: () => Date.now() - start < 1_000 }]));
    expect(kinds).toEqual([]);
    expect(tookMs).toBeLessThan(2_000);
  });

  it("names a widget that still waits after its time, also beside one that passed", async () => {
    const { kinds, tookMs } = await checked(pageWith([{ id: "a", waits: () => false }, { id: "b", waits: () => true }]));
    expect(kinds).toEqual(["Cloudflare Turnstile"]);
    expect(tookMs).toBeGreaterThan(4_000);
    expect(tookMs).toBeLessThanOrEqual(5_000);
  });

  it.each([
    ["does not answer", () => new Promise<boolean>(() => {})],
    ["cannot be asked", () => Promise.reject(new Error("Internal error"))],
  ])("names a widget that %s", async (_why, waits) => {
    const { kinds, tookMs } = await checked(pageWith([{ id: "a", waits }]));
    expect(kinds).toEqual(["Cloudflare Turnstile"]);
    expect(tookMs).toBeLessThanOrEqual(5_250);
  });

  it("says nothing is known when it was stopped", async () => {
    const start = Date.now();
    const { kinds, tookMs } = await checked(pageWith([{ id: "a", waits: () => true }]), () => Date.now() - start >= 1_000);
    expect(kinds).toBeNull();
    expect(tookMs).toBeLessThan(2_000);
  });
});

describe("whether a Turnstile widget waits for a click", () => {
  const waits = new Function(`return ${WIDGET_WAITS}`)() as (this: HTMLElement) => boolean;
  const { document } = new Window();

  /** The page Turnstile builds: the frame in a closed shadow root, and its token's input beside that root's host. A div stands for the frame. */
  function widget(id: string, { token = "", width = 300, height = 65, field = "cf-turnstile-response" } = {}): HTMLElement {
    const wrapper = document.createElement("div");
    const host = document.createElement("div");
    const input = document.createElement("input");
    Object.assign(input, { type: "hidden", name: field, id: `${id}_response`, value: token });
    wrapper.append(host, input);
    document.body.append(wrapper);
    const frame = document.createElement("div");
    frame.id = id;
    frame.getBoundingClientRect = () => ({ width, height }) as ReturnType<HTMLElement["getBoundingClientRect"]>;
    host.attachShadow({ mode: "closed" }).append(frame);
    return frame;
  }

  afterEach(() => { document.body.replaceChildren(); });

  it("reads each widget's own token, whatever the page names its field", () => {
    const passed = widget("cf-chl-widget-a", { token: "secret", field: "custom" });
    const waiting = widget("cf-chl-widget-b");
    expect(waits.call(passed)).toBe(false);
    expect(waits.call(waiting)).toBe(true);
  });

  it.each([[0, 0], [1, 1]])("leaves out an invisible widget of %i by %i", (width, height) => {
    expect(waits.call(widget("cf-chl-widget-a", { width, height }))).toBe(false);
  });
});
