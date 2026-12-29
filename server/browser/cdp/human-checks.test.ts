import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CdpSession } from "./connection.ts";
import type { FrameRecord, FrameTree } from "./frames.ts";
import { openHumanChecks } from "./human-checks.ts";

const TURNSTILE = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0";

interface Widget { id: string; url?: string; size?: [number, number] | "none" }

/** A page with these widgets in frames, whose answer to "how many passed" the test changes. */
function pageWith(widgets: Widget[], passed: () => number | Promise<number>) {
  const session = {
    send: async (method: string, params: { frameId?: string; backendNodeId?: number }) => {
      if (method === "DOM.getFrameOwner") return { backendNodeId: widgets.findIndex((widget) => widget.id === params.frameId) };
      if (method === "DOM.getBoxModel") {
        const size = widgets[params.backendNodeId!]!.size ?? [300, 65];
        if (size === "none") throw new Error("DOM.getBoxModel: Could not compute box model.");
        return { model: { width: size[0], height: size[1] } };
      }
      return { result: { type: "number", value: await passed() } };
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

async function checked(frames: FrameTree, waitMs = 5_000): Promise<{ kinds: string[]; tookMs: number }> {
  const from = Date.now();
  let tookMs = 0;
  const checks = openHumanChecks(frames, waitMs).then((found) => { tookMs = Date.now() - from; return found; });
  await vi.advanceTimersByTimeAsync(20_000);
  return { kinds: (await checks).map((check) => check.kind), tookMs };
}

describe("human checks that wait for a person", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("leaves out a Turnstile widget that has passed, at once", async () => {
    expect(await checked(pageWith([{ id: "a" }], () => 1))).toEqual({ kinds: [], tookMs: 0 });
  });

  it.each([[[0, 0]], [[1, 1]], ["none"]] as Array<[Widget["size"]]>)("leaves out an invisible widget (%j) that has no token", async (size) => {
    expect(await checked(pageWith([{ id: "a", size }], () => 0))).toEqual({ kinds: [], tookMs: 0 });
  });

  it("gives a visible widget time to pass on its own", async () => {
    const start = Date.now();
    const { kinds, tookMs } = await checked(pageWith([{ id: "a" }], () => (Date.now() - start >= 1_000 ? 1 : 0)));
    expect(kinds).toEqual([]);
    expect(tookMs).toBeLessThan(2_000);
  });

  it("names a visible widget that still waits, after the time it gets", async () => {
    const { kinds, tookMs } = await checked(pageWith([{ id: "a" }], () => 0));
    expect(kinds).toEqual(["Cloudflare Turnstile"]);
    expect(tookMs).toBeGreaterThan(4_000);
    expect(tookMs).toBeLessThanOrEqual(5_000);
  });

  it("names the check when only one of two visible widgets passed", async () => {
    expect((await checked(pageWith([{ id: "a" }, { id: "b" }], () => 1))).kinds).toEqual(["Cloudflare Turnstile"]);
  });

  it("names the check when the page does not answer", async () => {
    const { kinds, tookMs } = await checked(pageWith([{ id: "a" }], () => new Promise<number>(() => {})));
    expect(kinds).toEqual(["Cloudflare Turnstile"]);
    expect(tookMs).toBeLessThanOrEqual(5_250);
  });

  it("keeps the other checks beside a Turnstile widget that passed", async () => {
    const frames = pageWith([{ id: "a" }, { id: "b", url: "https://www.google.com/recaptcha/api2/anchor?k=1" }], () => 1);
    expect((await checked(frames)).kinds).toEqual(["reCAPTCHA"]);
  });
});
