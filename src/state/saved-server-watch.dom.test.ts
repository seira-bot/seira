// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveConnectionStrip } from "@/components/LiveConnectionStrip";
import { markCloudAsleep, markCloudAwake, resetCloudPowerForTests } from "@/lib/cloud-power";
import { onLiveData, serverDown } from "@/lib/server-answer";
import { SavedServerWatch } from "./saved-server-watch";
import { StoreProvider, useStore, type AppState } from "./store";

vi.mock("@/lib/saved-copy-page", async (original) => ({ ...await original<typeof import("@/lib/saved-copy-page")>(), useSavedCopy: () => COPY }));
const COPY = {};

class Stream {
  static all: Stream[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor() { Stream.all.push(this); }
  hello() {
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "run:1" }) });
  }
}

type Reply = "gone" | "silent" | "ok";
let session: Reply, roster: Reply;
let asked: number[], reads: number;
let rosterWaits: Array<(answer: Response) => void>;
let seen: AppState, root: Root, host: HTMLElement;

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const bots = () => json({ bots: [], groups: [], sections: [] });
const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1_000);
const latest = () => Stream.all.at(-1)!;

function Probe() {
  seen = useStore().state;
  return createElement(LiveConnectionStrip, { connected: seen.connected, hydrated: seen.hydrated === true });
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  localStorage.clear();
  Stream.all = []; asked = []; reads = 0; rosterWaits = [];
  session = roster = "ok";
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const isSession = path === "/api/auth/session", isRoster = path === "/api/bots?messages=1";
    // The connection strip's own look at the session is not one of these tries.
    if (isSession && init?.cache === "no-store") asked.push(Date.now() / 1_000);
    if (isRoster) reads += 1;
    const reply = isRoster ? roster : session;
    if (reply === "gone") return Promise.reject(new TypeError("Failed to fetch"));
    if (reply === "silent") return new Promise<Response>((done, fail) => {
      if (isRoster) rosterWaits.push(done);
      init?.signal?.addEventListener("abort", () => fail(new DOMException("", "AbortError")));
    });
    return Promise.resolve(isRoster ? bots() : json(isSession ? { environmentId: "e" } : {}));
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  root.unmount();
  host.remove();
  resetCloudPowerForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const open = () => flushSync(() => root.render(createElement(StoreProvider, null, createElement(SavedServerWatch), createElement(Probe))));

it("holds the stream while the server is down, then connects once and loads by itself", async () => {
  session = roster = "gone";
  open();
  await seconds(0);
  latest().onerror!();
  await seconds(0);
  expect(serverDown()).toBe(true);
  await seconds(40);
  expect(Stream.all).toHaveLength(1);
  expect(asked).toEqual([0, 5, 15]);
  expect(host.querySelector("[data-live-connection]")).toBeNull();
  session = roster = "ok";
  await seconds(5);
  expect(serverDown()).toBe(false);
  expect(Stream.all).toHaveLength(2);
  latest().hello();
  await seconds(1);
  expect(seen.hydrated).toBe(true);
  await seconds(120);
  expect(asked).toEqual([0, 5, 15, 45]);
});

it("loads when the server is back although its stream never opens and the first read got no answer", async () => {
  session = roster = "silent";
  const live = vi.fn(), end = onLiveData(live);
  open();
  await seconds(12);
  expect(serverDown()).toBe(true);
  expect(reads).toBe(1);
  session = roster = "ok";
  await seconds(4);
  expect(seen.hydrated).toBe(true);
  expect(reads).toBe(2);
  expect(live).toHaveBeenCalledTimes(1);
  end();
});

it("does not let a read from before put old bots over the new ones", async () => {
  session = roster = "silent";
  open();
  await seconds(12);
  session = roster = "ok";
  await seconds(4);
  const loaded = seen.bots;
  rosterWaits[0]!(json({ bots: [{ id: "old", threadId: "t", name: "Old", messages: [] }], groups: [], sections: [] }));
  await seconds(1);
  expect(seen.bots).toBe(loaded);
});

it("counts an open stream as an answer, and starts over when that stream is lost", async () => {
  roster = "silent";
  open();
  await seconds(0);
  latest().onopen!();
  await seconds(30);
  expect(asked).toEqual([]);
  session = "gone";
  latest().onerror!();
  await seconds(0);
  expect(asked).toEqual([30]);
  expect(serverDown()).toBe(true);
});

it("asks nothing once the live data is there", async () => {
  open();
  await seconds(0);
  latest().hello();
  await seconds(0);
  expect(seen.hydrated).toBe(true);
  session = "gone";
  latest().onerror!();
  await seconds(120);
  expect(asked).toEqual([]);
  expect(serverDown()).toBe(false);
});

it("never asks a sleeping Cloud, and asks again when the stream does not open after it woke", async () => {
  roster = "silent";
  open();
  await seconds(0);
  latest().hello();
  markCloudAsleep();
  await seconds(20);
  expect(asked).toEqual([]);
  session = "silent";
  markCloudAwake();
  await seconds(10);
  expect(asked).toEqual([25]);
  expect(serverDown()).toBe(true);
  markCloudAsleep();
  await seconds(60);
  expect(asked).toEqual([25]);
});

it("still says that this device is offline while the server does not answer", async () => {
  session = roster = "gone";
  open();
  await seconds(0);
  latest().onerror!();
  await seconds(0);
  flushSync(() => window.dispatchEvent(new Event("offline")));
  expect(host.querySelector("[data-live-connection]")?.getAttribute("data-live-connection")).toBe("offline");
});
