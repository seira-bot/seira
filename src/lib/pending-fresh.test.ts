// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/state/api", () => ({ api }));

import { cancelPendingFresh, deferStartFresh, flushAllPendingFresh, flushPendingFresh, hasPendingFresh } from "./pending-fresh";

const defer = (botId = "meti", threadId = "t1", onError = vi.fn()) => deferStartFresh({ botId, threadId, delayMs: 8000, onError });

beforeEach(() => {
  vi.useFakeTimers();
  api.mockClear();
});
afterEach(async () => {
  await flushAllPendingFresh();
  vi.useRealTimers();
});

describe("a start-fresh request held for Undo", () => {
  it("sends nothing before the delay and sends once after it", async () => {
    defer();
    await vi.advanceTimersByTimeAsync(7999);
    expect(api).not.toHaveBeenCalled();
    expect(hasPendingFresh("meti", "t1")).toBe(true);
    await vi.advanceTimersByTimeAsync(2);
    expect(api).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledWith("/api/bots/meti/start-fresh", { method: "POST", body: JSON.stringify({ threadId: "t1" }), keepalive: true });
    expect(hasPendingFresh("meti", "t1")).toBe(false);
  });

  it("sends nothing when it is cancelled", async () => {
    defer();
    expect(cancelPendingFresh("meti", "t1")).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(api).not.toHaveBeenCalled();
    expect(cancelPendingFresh("meti", "t1")).toBe(false);
  });

  it("holds one request for a thread, however often it is asked", async () => {
    defer();
    defer();
    await vi.advanceTimersByTimeAsync(8001);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("is sent at once by a message in the same thread, and not by a message in another", async () => {
    defer();
    await flushPendingFresh("meti", "other");
    await flushPendingFresh("atlas", "t1");
    await flushPendingFresh("meti", undefined);
    expect(api).not.toHaveBeenCalled();
    await flushPendingFresh("meti", "t1");
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("is sent when the page is hidden", async () => {
    defer();
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("reports an error of the server", async () => {
    const onError = vi.fn();
    api.mockRejectedValueOnce(new Error("busy"));
    defer("meti", "t1", onError);
    await flushPendingFresh("meti", "t1");
    expect(onError).toHaveBeenCalledWith("busy");
  });
});
