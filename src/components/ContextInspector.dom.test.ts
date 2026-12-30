// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { KnowledgeTurn } from "../../shared/knowledge-activity";
import type { Bot } from "@/state/store";
import type * as Store from "@/state/store";
import { setLocale } from "@/lib/i18n";
import { setInterfaceMode } from "@/lib/interface-mode";
import { focusActivityRun } from "@/lib/activity-focus";
import { publishLiveFrame, publishMissedFrames } from "@/lib/live-events";
import { ActivityPanel } from "./ActivityPanel";

const fixture = vi.hoisted(() => ({ connected: true }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof Store>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, connected: fixture.connected }, dispatch: vi.fn() }) };
});

const bot = {
  id: "bot", name: "Scout", threadId: "alpha", tasks: [{ threadId: "alpha", title: "First" }, { threadId: "beta", title: "Second" }],
} as unknown as Bot;
const turn: KnowledgeTurn = {
  at: "2026-08-07T10:00:00.000Z", threadId: "alpha", turnId: "run",
  skills: [
    { name: "agenda", source: "private", selection: "command", status: "delivered" },
    { name: "notes", source: "library", selection: "automatic", status: "read" },
    { name: "digest", source: "project", selection: "command", status: "failed", reason: "changed" },
  ],
};
const second: KnowledgeTurn = {
  ...turn, threadId: "beta", at: "2026-08-07T10:03:00.000Z",
  skills: [{ name: "summary", source: "imported", selection: "command", status: "unknown", reason: "interrupted" }],
};
let root: Root;
let host: HTMLDivElement;
const fetchMock = vi.fn();
const response = (...context: KnowledgeTurn[]) => Response.json({ rows: [], context });
const mount = (threadId = bot.threadId) => act(async () => { root.render(createElement(ActivityPanel, { bot: { ...bot, threadId } })); });
const controls = () => [...host.querySelectorAll<HTMLButtonElement>("[data-context-turn] button")];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.connected = true;
  setInterfaceMode("advanced");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("fetch", fetchMock.mockReset().mockImplementation(async () => response(turn)));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setLocale("en");
  setInterfaceMode("simple");
});

it("opens the requested turn without tool rows, distinguishes a read from delivery and shows safe reasons", async () => {
  focusActivityRun({ botId: bot.id, threadId: "alpha", turnId: "run" });
  await mount();
  const button = controls()[0]!;
  expect(button.getAttribute("aria-expanded")).toBe("true");
  const details = document.getElementById(button.getAttribute("aria-controls")!)!;
  expect(details.hidden).toBe(false);
  expect(details.textContent).toContain("Skills: 3");
  expect([...details.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
    "agendaPrivate · Slash commandSent to the AI", "notesLibrary · Chosen by the AIRead", "digestProject · Slash commandFailed · Skill changed",
  ]);
  expect(host.textContent).not.toContain("Nothing yet");
  await act(async () => { button.click(); });
  expect(details.hidden).toBe(true);
  expect(host.textContent).not.toContain("agenda");
  expect(button.textContent, "a closed turn still says that a skill failed").toMatch(/Skills for this turnFailed$/);
});

it("keeps the keyboard target and disclosure when another turn arrives and when replay needs a fresh snapshot", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount();
  const button = controls()[0]!;
  button.focus();
  await act(async () => { button.click(); });
  fetchMock.mockImplementation(async () => response({ ...second, threadId: "alpha", turnId: "next" }, { ...turn, skills: [turn.skills[1]!] }));
  await act(async () => {
    publishLiveFrame({ kind: "runtime", event: { type: "turn.completed", eventId: "next", createdAt: second.at, threadId: "alpha", provider: "test", ok: true } });
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(controls()[1]).toBe(button);
  expect(document.activeElement).toBe(button);
  expect(host.textContent).toContain("Skills: 1");
  expect(host.textContent).not.toContain("agenda");
  const pending = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(pending.promise);
  await act(async () => { publishMissedFrames(); });
  expect(host.textContent).not.toContain("notes");
  expect(host.textContent).not.toContain("Skills: 1");
  expect(document.activeElement).toBe(button);
  await act(async () => { pending.resolve(response(turn)); });
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("Skills: 3");
});

it("revokes data before the new request finishes and ignores a superseded response", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount();
  await act(async () => { controls()[0]!.click(); });
  const late = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(late.promise).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Reload activity"]')!.click(); });
  await act(async () => { publishLiveFrame({ kind: "config" }); });
  expect(host.textContent).not.toContain("agenda");
  expect(host.textContent).not.toContain("Skills: 3");
  await act(async () => { late.resolve(response(turn)); await vi.advanceTimersByTimeAsync(500); });
  expect(host.textContent).toContain("Only admins");
  expect(controls()).toHaveLength(0);
});

it("does not restore another thread's disclosure even when the turn IDs match", async () => {
  setLocale("pt-br");
  host.dir = "rtl";
  await mount();
  const late = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(late.promise).mockImplementation(async () => response(second));
  await act(async () => { controls()[0]!.click(); });
  await mount("beta");
  await act(async () => { late.resolve(response(turn)); });
  expect(fetchMock.mock.calls.at(-1)![0]).toContain("threadId=beta&context=1");
  expect(controls()[0]!.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { controls()[0]!.click(); });
  expect(host.textContent).toContain("Habilidades desta rodada");
  expect(host.textContent).toContain("Entrega desconhecida · Interrompida");
  expect(host.textContent).not.toContain("agenda");
  fetchMock.mockImplementation(async () => response(second, turn));
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-activity-scope="all"]')!.click(); });
  expect(controls().map((item) => item.querySelector('[dir="auto"]')?.textContent)).toEqual(["Second", "First"]);
});

it("drops details on disconnect and asks for a fresh projection only in connected Advanced mode", async () => {
  await mount();
  await act(async () => { controls()[0]!.click(); });
  fixture.connected = false;
  await mount();
  expect(host.textContent).not.toContain("agenda");
  expect(fetchMock.mock.calls.at(-1)![0]).not.toContain("context=");
  fixture.connected = true;
  await mount();
  expect(fetchMock.mock.calls.at(-1)![0]).toContain("context=1");
  expect(controls()).toHaveLength(1);
  await act(async () => { setInterfaceMode("simple"); });
  expect(fetchMock.mock.calls.at(-1)![0]).not.toContain("context=");
  expect(controls()).toHaveLength(0);
});
