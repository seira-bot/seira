// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ESTATE_ENDED } from "../../shared/estate-connection";
import { describeEntry, type ActivityEntry } from "@/lib/activity";
import { setLocale, t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { EstateConnectionSettings } from "./EstateConnectionSettings";
import { OverviewPage } from "./settings/pages/PlacePages";
import { fullContext } from "./settings/settings-index";
import { SettingsShellContext, type SettingsShell } from "./settings/settings-shell";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()), api: fixture.api,
  useStore: () => ({ state: { config: {}, instances: [], bots: [] }, dispatch: vi.fn() }),
}));
vi.mock("./settings/pages/SettingsPlaceSummary", () => ({ SettingsPlaceSummary: () => null }));
vi.mock("./PlaceLookCard", () => ({ PlaceLookRows: () => null }));
vi.mock("./DefaultBotControls", () => ({ DefaultBotSidebarRow: () => null }));
vi.mock("./CustomDomainSettings", () => ({ CustomDomainSettings: () => null }));
vi.mock("./settings/phone-status", () => ({ usePhonePlaceState: () => ({ kind: "unknown" }) }));
vi.mock("@/lib/connected-apps", async (original) => ({ ...(await original<object>()), preloadConnectedApps: () => new Promise(() => {}) }));

const PATH = "/api/estates/connection";
const LATER = Date.now() + 600_000;
const CODE = { userCode: "ABCD-1234", verificationUrl: "https://estates.example.test/connect", warning: "from the server" };
const mine = { state: "pending", expiresAt: LATER, code: CODE };
const others = { state: "pending", expiresAt: LATER };
const connected = { state: "connected", approvedAt: Date.UTC(2026, 0, 5, 12), endsAt: Date.UTC(2026, 1, 4, 12) };
let host: HTMLDivElement;
let root: Root;

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const answer = (value: unknown) => (value instanceof Error ? fixture.api.mockRejectedValueOnce(value) : fixture.api.mockResolvedValueOnce(value));
const refused = (status: number) => new ApiError("server words", status, { error: "server words" });
const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")].map((one) => one.textContent || one.getAttribute("aria-label"));
const click = async (name: string) => {
  const target = [...host.querySelectorAll("button")].find((one) => one.textContent === name);
  expect(target, `button ${name}`).toBeTruthy();
  await act(async () => { target!.click(); await vi.advanceTimersByTimeAsync(0); });
};
const sent = () => fixture.api.mock.calls.map(([path, init]) => `${init?.method ?? "GET"} ${path}`);
async function open(first: unknown) {
  answer(first);
  answer(first);
  await act(async () => { root.render(createElement(StrictMode, null, createElement(EstateConnectionSettings))); });
  await settle();
}
const poll = async (next: unknown) => {
  answer(next);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.now() });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("each state", () => {
  it("offers nothing to press while the service is unavailable", async () => {
    await open({ state: "unavailable" });
    expect(text()).toContain("Not available yet");
    expect(buttons()).toEqual([]);
  });

  it("shows the code, its page, its end and the warning, and puts the code in no address", async () => {
    await open({ state: "none" });
    answer(mine);
    await click("Connect");
    expect(sent().at(-1)).toBe(`POST ${PATH}`);
    expect(host.querySelector("code")?.textContent).toBe("ABCD-1234");
    expect(document.activeElement).toBe(host.querySelector("[data-estate-code]"));
    expect(text()).toContain("The code works until");
    expect(text()).toContain("Enter this code only if you started this connection yourself.");
    const links = [...host.querySelectorAll("a")];
    expect(links.map((one) => one.getAttribute("href"))).toEqual([CODE.verificationUrl]);
    expect(links[0]!.rel).toContain("noreferrer");
  });

  it("makes no link of an address that is not a web page", async () => {
    await open({ ...mine, code: { ...CODE, verificationUrl: "javascript:alert(1)" } });
    expect(host.querySelector("a")).toBeNull();
  });

  it("says that another sign-in asked for a code, without one, and can replace it", async () => {
    await open(others);
    expect(host.querySelector("code")).toBeNull();
    expect(text()).toContain("Someone asked for a code from another sign-in.");
    answer(mine);
    await click("Get a new code");
    expect(host.querySelector("code")?.textContent).toBe("ABCD-1234");
  });

  it("follows a request until it is approved, then stops asking", async () => {
    await open(mine);
    await poll(mine);
    await poll(new TypeError("fetch failed"));
    expect(host.querySelector("code")?.textContent).toBe("ABCD-1234");
    await poll(connected);
    expect(host.querySelector("[data-estate-said]")?.textContent).toBe("Connected");
    expect(text()).toContain("Since Jan 5, 2026");
    expect(text()).toContain("Ends on Feb 4, 2026.");
    expect(text()).not.toContain("could not be read");
    const before = fixture.api.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(fixture.api.mock.calls.length).toBe(before);
  });

  it("gives plain words for each reason, and offers Connect again", async () => {
    const seen = new Set<string>();
    for (const reason of ESTATE_ENDED) {
      await open({ state: "ended", reason });
      const line = text();
      expect(line).not.toContain(reason.includes("_") ? reason : "estateConnection");
      seen.add(line);
      expect(buttons()).toEqual(["Connect again"]);
      await act(async () => root.unmount());
      root = createRoot(host);
    }
    expect(seen.size).toBe(ESTATE_ENDED.length);
  });
});

describe("disconnect", () => {
  it("asks first, and Cancel keeps the connection and the focus", async () => {
    await open(connected);
    await click("Disconnect");
    expect(text()).toContain("you need a new code");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click("Cancel");
    expect(sent().every((call) => call.startsWith("GET"))).toBe(true);
    expect(document.activeElement?.textContent).toBe("Disconnect");
  });

  it("says when the service did not hear it", async () => {
    await open(connected);
    await click("Disconnect");
    answer({ state: "none", revoked: false });
    await click("Disconnect");
    expect(sent().at(-1)).toBe(`DELETE ${PATH}`);
    expect(text()).toContain("ends by itself after 30 days");
    expect(document.activeElement?.textContent).toBe("Connect");
    expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
  });

  it("says only that it is done when the service heard it", async () => {
    await open(connected);
    await click("Disconnect");
    answer({ state: "none", revoked: true });
    await click("Disconnect");
    expect([...host.querySelectorAll('[role="status"]')].at(-1)?.textContent).toBe("Disconnected.");
  });

  it("stops an open request without a question", async () => {
    await open(mine);
    answer({ state: "none", revoked: true });
    await click("Stop");
    expect(host.querySelector("code")).toBeNull();
    expect(text()).toContain("the code no longer works.");
  });
});

describe("an answer that is late or refused", () => {
  it("says that a connection can remain when the service did not hear Stop", async () => {
    await open(mine);
    answer({ state: "none", revoked: false });
    await click("Stop");
    expect(text()).toContain("If the code was already approved, the connection there ends by itself after 30 days.");
  });

  it("lets no other read drop the answer to Stop", async () => {
    await open(mine);
    await poll(new TypeError("fetch failed"));
    let late!: (value: unknown) => void;
    fixture.api.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    await click("Stop");
    await click("Try again");
    await act(async () => { late({ state: "none", revoked: false }); await vi.advanceTimersByTimeAsync(0); });
    expect(text()).toContain("did not hear it");
  });

  it("drops an old error once the state moves on", async () => {
    await open(mine);
    answer(refused(500));
    answer(mine);
    await click("Stop");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("did not work");
    await poll(connected);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("drops a read that began before Stop", async () => {
    await open(mine);
    let late!: (value: unknown) => void;
    fixture.api.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    answer({ state: "none", revoked: true });
    await click("Stop");
    await act(async () => { late(mine); await vi.advanceTimersByTimeAsync(0); });
    expect(host.querySelector("code")).toBeNull();
  });

  it("reads the state again after a refused Connect", async () => {
    await open({ state: "none" });
    answer(refused(409));
    answer(connected);
    await click("Connect");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed in the meantime");
    expect(text()).toContain("Since Jan 5, 2026");
  });

  it("says that the service did not answer", async () => {
    await open({ state: "none" });
    answer(refused(503));
    answer({ state: "none" });
    await click("Connect");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("did not answer");
    expect(buttons()).toEqual(["Connect"]);
  });

  it("shows no control to a session that the server refuses, and nothing on a server without the route", async () => {
    await open(refused(403));
    expect(text()).toContain("Only an admin");
    expect(buttons()).toEqual([]);
    await act(async () => root.unmount());
    root = createRoot(host);
    await open(refused(404));
    expect(host.innerHTML).toBe("");
  });

  it("offers another try when the first read fails", async () => {
    await open(new TypeError("fetch failed"));
    answer({ state: "none" });
    await click("Try again");
    expect(buttons()).toEqual(["Connect"]);
  });
});

it("is on Overview for an admin of a self-hosted server alone", async () => {
  fixture.api.mockResolvedValue({ state: "none" });
  const show = async (over: Parameters<typeof fullContext>[0], kind = "server") => {
    const shell = { ctx: fullContext({ here: false, ...over }), place: { name: "box", kind, color: null, named: true }, go: vi.fn(), anchor: null } as unknown as SettingsShell;
    await act(async () => { root.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(OverviewPage))); });
    await settle();
    const shown = host.querySelector('[data-settings-block="estates"]') !== null;
    await act(async () => root.unmount());
    root = createRoot(host);
    return shown;
  };
  expect(await show({})).toBe(true);
  expect(await show({ admin: false })).toBe(false);
  expect(await show({ client: true })).toBe(false);
  expect(await show({ cloud: true }, "cloud")).toBe(false);
  expect(await show({ here: true }, "computer")).toBe(false);
});

it("names both changes in the admin activity list", () => {
  const row = (action: string) => describeEntry({ type: "admin", action } as unknown as ActivityEntry);
  expect(row("estates.request")).toBe(t("activity.action.estates.request"));
  expect(row("estates.disconnect")).toBe(t("activity.action.estates.disconnect"));
});
