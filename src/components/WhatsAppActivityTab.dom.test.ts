// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { WHATSAPP_ACTIVITY_POLL_MS } from "@/lib/whatsapp-activity";
import { WHATSAPP_ACTIVITY_LIMIT, type WhatsAppActivityLine } from "../../shared/whatsapp-activity";
import { WhatsAppActivityTab } from "./WhatsAppActivityTab";

const NOW = new Date(2027, 0, 15, 14, 30).getTime();
const NAMES: Record<string, string> = { b1: "Rhea", b2: "Kiri" };
const botName = (id: string) => NAMES[id] ?? "Removed bot";

let host: HTMLDivElement;
let root: Root;
let paths: string[];
let answer: () => Promise<Response> | Response;
const lines = (list: readonly WhatsAppActivityLine[]) => () => new Response(JSON.stringify({ lines: list }), { status: 200, headers: { "content-type": "application/json" } });
const show = (numberId = "n1") => act(async () => { root.render(createElement(WhatsAppActivityTab, { numberId, botName })); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const rows = () => [...host.querySelectorAll("li > span")].map((node) => node.textContent);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  paths = [];
  answer = lines([]);
  vi.stubGlobal("fetch", async (path: string) => {
    paths.push(path);
    return answer();
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("says which bot did what and when, in the order of the server", async () => {
  answer = lines([
    { at: NOW - 60_000, event: "unsent", bot: "b1" },
    { at: NOW - 120_000, event: "handoff", bot: "b1", to: "b2" },
    { at: NOW - 3 * 24 * 60 * 60_000, event: "sent", bot: "b2" },
  ]);
  await show();
  expect(paths).toEqual(["/api/whatsapp/numbers/n1/activity"]);
  expect(rows()).toEqual(["A message from Rhea was unsent", "Rhea handed a chat to Kiri", "Kiri sent a message"]);
  const times = [...host.querySelectorAll("time")];
  expect(times.map((node) => node.dateTime)).toEqual([NOW - 60_000, NOW - 120_000, NOW - 3 * 24 * 60 * 60_000].map((at) => new Date(at).toISOString()));
  expect(times[0]!.textContent).toMatch(/^0?2:29/u);
  expect(times[0]!.textContent).not.toContain("Jan");
  expect(times[2]!.textContent).toMatch(/Jan 12.*2:30/u);
});

it("gives a bot that is gone a plain name, and never its id", async () => {
  answer = lines([
    { at: NOW, event: "sent", bot: "gone-id" },
    { at: NOW, event: "unsent", bot: "gone-id" },
    { at: NOW, event: "handoff", bot: "gone-id", to: "gone-too" },
    { at: NOW, event: "given", to: "b2" },
  ]);
  await show();
  expect(rows()).toEqual(["Removed bot sent a message", "A message from Removed bot was unsent", "Removed bot handed a chat to Removed bot", "You handed a chat to Kiri"]);
  expect(host.innerHTML).not.toMatch(/gone-/u);
});

it("says that it reads, and then that there is nothing yet", async () => {
  let done = (_response: Response): void => {};
  answer = () => new Promise<Response>((resolve) => { done = resolve; });
  await show();
  expect(host.querySelector("[role=status]")).not.toBeNull();
  expect(host.textContent).not.toContain("Nothing yet.");
  await act(async () => done(lines([])()));
  expect(host.querySelector("[role=status]")).toBeNull();
  expect(host.textContent).toBe("Nothing yet. What bots send with this number shows here.");
});

it("says that older lines are left out only when the list is full", async () => {
  const full = Array.from({ length: WHATSAPP_ACTIVITY_LIMIT }, (_, index): WhatsAppActivityLine => ({ at: NOW - index, event: "sent", bot: "b1" }));
  answer = lines(full.slice(1));
  await show();
  expect(host.textContent).not.toContain("Only the newest");
  answer = lines(full);
  await pass(WHATSAPP_ACTIVITY_POLL_MS);
  expect(rows()).toHaveLength(WHATSAPP_ACTIVITY_LIMIT);
  expect(host.textContent).toContain("Only the newest 100 are shown.");
});

it("keeps its lines when a read fails, says so, and reads on until it closes", async () => {
  answer = () => new Response("{}", { status: 500 });
  await show();
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Couldn't show the activity. Trying again…");
  answer = lines([{ at: NOW, event: "sent", bot: "b1" }]);
  await pass(WHATSAPP_ACTIVITY_POLL_MS);
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(rows()).toEqual(["Rhea sent a message"]);
  answer = () => new Response("{}", { status: 500 });
  await pass(WHATSAPP_ACTIVITY_POLL_MS);
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  expect(rows()).toEqual(["Rhea sent a message"]);
  await act(async () => root.render(null));
  const before = paths.length;
  await pass(WHATSAPP_ACTIVITY_POLL_MS * 3);
  expect(paths).toHaveLength(before);
});

it("shows nothing of the number before", async () => {
  answer = lines([{ at: NOW, event: "sent", bot: "b1" }]);
  await show();
  answer = () => new Promise<Response>(() => {});
  await show("n2");
  expect(paths.at(-1)).toBe("/api/whatsapp/numbers/n2/activity");
  expect(rows()).toEqual([]);
});

it("drops a read that ends after its number left the screen, also one that fails", async () => {
  const ends: ((response: Response) => void)[] = [];
  answer = () => new Promise<Response>((resolve) => { ends.push(resolve); });
  await show();
  await show("n2");
  await act(async () => ends[0]!(new Response("{}", { status: 500 })));
  expect(host.querySelector("[role=alert]")).toBeNull();
  expect(host.querySelector("[role=status]")).not.toBeNull();
  await act(async () => root.render(null));
  await act(async () => ends[1]!(lines([])()));
  await pass(WHATSAPP_ACTIVITY_POLL_MS * 3);
  expect(paths).toHaveLength(2);
});
