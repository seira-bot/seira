// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { EstateTargetStatus } from "../../shared/estate-target";
import { describeEntry, type ActivityEntry } from "@/lib/activity";
import { setLocale, t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { EstatesSettings, EstateTargetSettings } from "./EstateTargetSettings";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: fixture.api }));

const PATH = "/api/estates/target";
const server = { address: "https://seira.example.test", audience: "link" } as const;
const status = (over: Partial<EstateTargetStatus>): EstateTargetStatus => ({ server: null, link: false, target: null, chosen: null, lost: false, ...over });
const both = status({ server, link: true, target: "server" });
let host: HTMLDivElement;
let root: Root;

const text = () => host.textContent ?? "";
const controls = () => [...host.querySelectorAll("button")];
const press = async (name: string) => {
  const target = controls().find((one) => one.textContent === name);
  expect(target, `button ${name}`).toBeTruthy();
  await act(async () => { target!.click(); });
};
const chosen = () => host.querySelector('[aria-checked="true"]')?.textContent;
const show = async (connection: "none" | "connected" = "none") => { await act(async () => { root.render(createElement(EstateTargetSettings, { connection })); }); };
const refused = (code: number) => new ApiError("server words", code, { error: "server words" });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows this server as a fact, with its address and who can open a page", async () => {
  fixture.api.mockResolvedValueOnce(status({ server, target: "server" }));
  await show();
  expect(text()).toContain("New Estates go on this server");
  expect(text()).toContain("https://seira.example.test");
  expect(text()).toContain("Anyone with the link can open one, without signing in.");
  expect(text()).not.toContain("Seira links");
  expect(controls()).toEqual([]);
});

it("names the tailnet as who can open a page", async () => {
  fixture.api.mockResolvedValueOnce(status({ server: { ...server, audience: "tailnet" }, target: "server" }));
  await show();
  expect(text()).toContain("Anyone on your tailnet who has the link can open one.");
});

it("shows Seira links alone as a fact", async () => {
  fixture.api.mockResolvedValueOnce(status({ link: true, target: "link" }));
  await show();
  expect(text()).toContain("New Estates go to Seira links");
  expect(controls()).toEqual([]);
});

it("says what turns one on when nothing works", async () => {
  fixture.api.mockResolvedValueOnce(status({}));
  await show();
  expect(text()).toContain("start Seira with --estates together with --tailscale or --domain");
  expect(controls()).toEqual([]);
});

it("lets an admin choose when both work, and says that what is online stays", async () => {
  fixture.api.mockResolvedValueOnce(both);
  await show();
  expect(chosen()).toBe("On this server");
  expect(text()).toContain("One that is already online stays where it is.");
  fixture.api.mockResolvedValueOnce({ ...both, target: "link", chosen: "link" });
  await press("Seira links");
  expect(fixture.api).toHaveBeenLastCalledWith(PATH, { method: "PUT", body: '{"target":"link"}' });
  expect(chosen()).toBe("Seira links");
  await press("Seira links");
  expect(fixture.api).toHaveBeenCalledTimes(2);
});

it("says that new Estates wait when the chosen way stopped, and offers the other", async () => {
  fixture.api.mockResolvedValueOnce(status({ server, chosen: "link" }));
  await show();
  expect(text()).toContain("Seira links don't work right now");
  fixture.api.mockResolvedValueOnce(status({ server, target: "server", chosen: "server" }));
  await press("Use this server");
  expect(text()).toContain("New Estates go on this server");
});

it("saves the shown default when an admin presses it", async () => {
  fixture.api.mockResolvedValueOnce(both).mockResolvedValueOnce({ ...both, chosen: "server" });
  await show();
  await press("On this server");
  expect(fixture.api).toHaveBeenLastCalledWith(PATH, { method: "PUT", body: '{"target":"server"}' });
});

it("asks again when the saved choice could not be read", async () => {
  fixture.api.mockResolvedValueOnce({ ...both, target: null, lost: true });
  await show();
  expect(text()).toContain("The saved choice could not be read");
  expect(controls().map((one) => one.textContent)).toEqual(["Use this server", "Use Seira links"]);
});

it("shows how it is now after a refused choice", async () => {
  fixture.api.mockResolvedValueOnce(both);
  await show();
  fixture.api.mockRejectedValueOnce(refused(409)).mockResolvedValueOnce(status({ server, target: "server" }));
  await press("Seira links");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("did not work");
  expect(text()).toContain("New Estates go on this server");
});

it("reads again once the server is connected", async () => {
  fixture.api.mockResolvedValueOnce(status({ server, target: "server" })).mockResolvedValueOnce(both);
  await show();
  await show("connected");
  expect(chosen()).toBe("On this server");
});

it("offers the choice as soon as the connection on the same page is approved", async () => {
  vi.useFakeTimers();
  let approved = false;
  fixture.api.mockImplementation(async (path: string) => (path === PATH ? approved ? both : status({ server, target: "server" })
    : approved ? { state: "connected", approvedAt: Date.now(), endsAt: Date.now() } : { state: "pending", expiresAt: Date.now() + 600_000 }));
  try {
    await act(async () => { root.render(createElement(EstatesSettings)); });
    expect(host.querySelector('[role="radiogroup"]')).toBeNull();
    approved = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(chosen()).toBe("On this server");
  } finally {
    vi.useRealTimers();
  }
});

it("shows nothing to a member or on a server without the route, and offers another try otherwise", async () => {
  for (const code of [403, 404]) {
    fixture.api.mockRejectedValueOnce(refused(code));
    await show();
    expect(host.innerHTML).toBe("");
    await act(async () => root.unmount());
    root = createRoot(host);
  }
  fixture.api.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(both);
  await show();
  await press("Try again");
  expect(chosen()).toBe("On this server");
});

it("names the change in the admin activity list", () => {
  expect(describeEntry({ type: "admin", action: "estates.target" } as unknown as ActivityEntry)).toBe(t("activity.action.estates.target"));
});
