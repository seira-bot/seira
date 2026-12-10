// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

const refusal = () => Object.assign(new Error("forbidden: this session lacks the admin scope"), { status: 403 });
const store = vi.hoisted(() => ({ refreshInstances: vi.fn() }));
const { marker } = vi.hoisted(() => ({ marker: (name: string) => () => `MARKER:${name};` }));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return {
    ...actual,
    useStore: () => ({ state: { ...actual.initialState, instances: [], bots: [] }, dispatch: vi.fn(), refreshInstances: store.refreshInstances }),
  };
});
vi.mock("@/state/team-people", () => ({ useTeamPeople: () => null }));
vi.mock("../../EnginesSettings", () => ({ EnginesSettings: marker("engines") }));
vi.mock("../../AutomaticRecoverySettings", () => ({ AutomaticRecoverySettings: marker("recovery") }));
vi.mock("../../AiPoolSettings", () => ({ AiPoolSettings: marker("pool") }));
vi.mock("../../DecisionModelSettings", () => ({ DecisionModelSettings: marker("routing") }));
vi.mock("../../ImageGenerationSettings", () => ({ ImageGenerationSettings: marker("images") }));
vi.mock("../../TeamSettingsDialog", () => ({ TeamSettingsDialog: () => null }));
vi.mock("../../keys/KeysPage", () => ({ KeysPage: marker("keys") }));

const { AiPage } = await import("./PlacePages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const NOTICE = "Only an admin of this installation can change this.";
const REFUSED = "Only the owner or an admin can manage AI providers here. Ask them, or sign in as an admin.";
let host: HTMLDivElement;
let root: Root | null = null;
const shell = { ctx: { advanced: false }, place: { kind: "computer", name: "This computer" }, page: "ai", anchor: null, go: vi.fn() } as unknown as SettingsShell;
const open = async () => {
  root = createRoot(host);
  await act(async () => { root!.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(AiPage))); });
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  setLocale("en");
  store.refreshInstances.mockReset();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ kind: "loopback", trust: "service" }), { status: 200 })));
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

it("shows the provider controls again once a later provider request succeeds, though the session read said no", async () => {
  let refuse!: (error: Error) => void;
  store.refreshInstances.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
  await open();
  await settle();
  expect(host.textContent).toContain(NOTICE);
  await act(async () => { refuse(refusal()); });
  const status = host.querySelector('[role="status"]');
  expect(status?.textContent).toBe(REFUSED);
  expect(host.textContent).not.toContain(NOTICE);
  expect(host.textContent).not.toContain("MARKER:engines");

  await act(async () => root!.unmount());
  store.refreshInstances.mockResolvedValue(undefined);
  await open();
  await settle();
  expect(host.textContent).toContain("MARKER:engines");
  expect(host.textContent).not.toContain(NOTICE);
  expect(host.querySelector("[data-admin-only]")).toBeNull();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("");
});

it("announces the refusal in a status region that stays in place when the notice goes away", async () => {
  store.refreshInstances.mockRejectedValueOnce(refusal());
  await open();
  await settle();
  const status = host.querySelector('[role="status"]')!;
  expect(status.querySelector("[data-admin-only]")?.textContent).toBe(REFUSED);
  await act(async () => root!.unmount());
  store.refreshInstances.mockResolvedValue(undefined);
  await open();
  await settle();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("");
  expect(host.querySelector("[data-admin-only]")).toBeNull();
});
