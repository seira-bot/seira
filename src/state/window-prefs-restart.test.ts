// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
}
afterEach(() => vi.unstubAllGlobals());

it("tells a restarted server what the open window shows, without a reload", async () => {
  const reports: any[] = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path === "/api/window-prefs") reports.push(JSON.parse(String(init?.body)));
    return Promise.resolve(new Response(JSON.stringify({ bots: [], groups: [], instances: [], routines: [], runs: [], webhooks: [], attempts: [] })));
  });
  const { StoreProvider } = await import("./store");
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root.render(createElement(StoreProvider, null)));
  const hello = () => FixtureEventSource.opened.at(-1)!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: `run-${Math.random()}:0` }) });
  await vi.waitFor(() => expect(FixtureEventSource.opened.length).toBeGreaterThan(0));
  hello();
  await vi.waitFor(() => expect(reports.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 400));
  const before = reports.length;
  hello();
  await vi.waitFor(() => expect(reports.length).toBeGreaterThan(before));
  expect(reports.at(-1).values).toMatchObject({ "appearance.showThreads": true });
  root.unmount();
});
