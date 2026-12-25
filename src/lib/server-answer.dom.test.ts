// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Reply = "gone" | "silent" | number;
let reply: Reply, asked: number[], retried: number;
let lib: typeof import("./server-answer");
let stop: () => void;
const onRetry = () => { retried += 1; };

const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);
const watch = () => { stop = lib.watchServer(); };
const visibility = (value: "hidden" | "visible") => { vi.spyOn(document, "visibilityState", "get").mockReturnValue(value); document.dispatchEvent(new Event("visibilitychange")); };

beforeEach(async () => {
  vi.useFakeTimers({ now: 0 });
  vi.resetModules();
  reply = 200; asked = []; retried = 0; stop = () => {};
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    asked.push(Date.now() / 1_000);
    if (reply === "gone") return Promise.reject(new TypeError("Failed to fetch"));
    if (reply === "silent") return new Promise((_done, fail) => init.signal!.addEventListener("abort", () => fail(new DOMException("", "AbortError"))));
    return Promise.resolve(new Response(JSON.stringify({ environmentId: "e" }), { status: reply }));
  });
  window.addEventListener("seira:retry-live-events", onRetry);
  lib = await import("./server-answer");
});
afterEach(() => {
  stop();
  window.removeEventListener("seira:retry-live-events", onRetry);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a server that does not answer", () => {
  it("is down after the first try, then is asked after 5, 10 and 30 seconds, and every 60", async () => {
    reply = "gone";
    watch();
    lib.noteStreamLost();
    await seconds(0);
    expect(lib.serverDown()).toBe(true);
    await seconds(230);
    expect(asked).toEqual([0, 5, 15, 45, 105, 165, 225]);
    expect(retried).toBe(0);
  });

  it("is asked at once with Try again, and the next wait starts from there", async () => {
    reply = "gone";
    watch();
    lib.noteStreamLost();
    await seconds(8);
    lib.askServerNow();
    await seconds(32);
    expect(asked).toEqual([0, 5, 8, 38]);
  });

  it("that says nothing at all counts as down too, and later tries wait longer for an answer", async () => {
    reply = "silent";
    watch();
    await seconds(9.9);
    expect(lib.serverDown()).toBe(false);
    await seconds(0.1);
    expect(lib.serverDown()).toBe(true);
    await seconds(60);
    expect(asked).toEqual([5, 15, 35]);
  });

  it("is down when only a proxy answers for it", async () => {
    reply = 502;
    watch();
    lib.noteStreamLost();
    await seconds(0);
    expect(lib.serverDown()).toBe(true);
  });

  it("that is back lets the live stream connect once, and drops the reads it left hanging", async () => {
    const back = vi.fn();
    lib.onServerBack(back);
    reply = "gone";
    watch();
    lib.noteStreamLost();
    await seconds(1);
    reply = 200;
    await seconds(4);
    expect(lib.serverDown()).toBe(false);
    expect([back.mock.calls.length, retried]).toEqual([1, 1]);
    lib.noteStreamOpen();
    await seconds(120);
    expect(asked).toEqual([0, 5]);
  });

  it("does not change what is on screen while it is only asked again", async () => {
    reply = "gone";
    watch();
    lib.noteStreamLost();
    await seconds(0);
    const seen = new Set<boolean>();
    const { createElement } = await import("react"), { createRoot } = await import("react-dom/client"), { flushSync } = await import("react-dom");
    const Shown = () => { const { down } = lib.useServerAnswer(); seen.add(down); return null; };
    const root = createRoot(document.createElement("div"));
    flushSync(() => root.render(createElement(Shown)));
    await seconds(120);
    expect([...seen]).toEqual([true]);
    root.unmount();
  });
});

describe("a server that answers", () => {
  it("is not down while its stream is open, however long the data takes", async () => {
    watch();
    lib.noteStreamOpen();
    await seconds(120);
    expect(asked).toEqual([]);
    expect(lib.serverDown()).toBe(false);
  });

  it.each([401, 403])("and refuses (%i) is not down: the sign-in is checked", async (status) => {
    reply = status;
    watch();
    lib.noteStreamLost();
    const ended = await import("./session-ended");
    await seconds(0);
    await ended.sessionCheck();
    expect(lib.serverDown()).toBe(false);
    expect(ended.sessionEnded()).toBe(true);
  });

  it("and refuses ends the session although an earlier check got no answer", async () => {
    reply = "silent";
    const ended = await import("./session-ended");
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => init.signal ? Promise.resolve(new Response("{}", { status: 401 })) : new Promise(() => {}));
    ended.noteRefusedRequest();
    watch();
    lib.noteStreamLost();
    await seconds(0);
    expect(ended.sessionEnded()).toBe(true);
  });
});

describe("when to ask", () => {
  it("nobody is asked before the saved copy is on screen, or after", async () => {
    reply = "gone";
    lib.noteStreamLost();
    await seconds(60);
    expect(asked).toEqual([]);
    watch();
    lib.noteStreamLost();
    await seconds(0);
    stop();
    expect(lib.serverDown()).toBe(false);
    expect(retried).toBe(1);
    await seconds(120);
    expect(asked).toEqual([60]);
  });

  it("a hidden window waits until it shows, then asks at once", async () => {
    reply = "gone";
    watch();
    visibility("hidden");
    await seconds(120);
    expect(asked).toEqual([]);
    expect(lib.serverDown()).toBe(false);
    visibility("visible");
    await seconds(0);
    expect(asked).toEqual([120]);
    window.dispatchEvent(new Event("online"));
    await seconds(0);
    expect(asked).toEqual([120, 120]);
  });
});
