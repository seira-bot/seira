// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OwnerHandoffBlock } from "../../shared/owner-handoff";
import { setLocale, t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { OwnerHandoffSettings } from "./OwnerHandoffSettings";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: fixture.api }));

const held = { key: true, owner: "ada@example.test", address: "https://studio.example.test", everyBotBoxed: true };
const ready = { ...held, ready: true };
const blocked = (reason: string, everyBotBoxed = true) => ({ ...held, ready: false, blocked: reason, everyBotBoxed });
const refused = (status: number) => new ApiError("internal words", status, { error: "internal words" });
let host: HTMLDivElement;
let root: Root;

const answer = (value: unknown) => (value instanceof Error ? fixture.api.mockRejectedValueOnce(value) : fixture.api.mockResolvedValueOnce(value));
async function open(first: unknown, sought = false) {
  answer(first);
  await act(async () => { root.render(createElement(OwnerHandoffSettings, { sought })); });
}
const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")].map((one) => one.textContent || one.getAttribute("aria-label"));
const toggle = () => host.querySelector<HTMLButtonElement>("[role=switch]");
const press = (target: HTMLElement | null | undefined) => act(async () => { expect(target).toBeTruthy(); target!.click(); });
const click = (name: string) => press([...host.querySelectorAll("button")].find((one) => one.textContent === name));
const sent = () => fixture.api.mock.calls.slice(1).map(([path, init]) => [init?.method ?? "GET", path, ...(init?.body ? [JSON.parse(init.body)] : [])]);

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

describe("without a key", () => {
  it("is not there, also for an admin without a sign-in and on an older server", async () => {
    for (const first of [{ key: false }, refused(403), refused(404)]) {
      await open(first);
      expect(host.innerHTML).toBe("");
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });

  it("says so to a person whom the search brought here", async () => {
    await open({ key: false }, true);
    expect(text()).toContain("No dashboard has a key to this server");
    expect(buttons()).toEqual([]);
  });
});

describe("with a key", () => {
  it("names the owner and the address, and says that the risk was accepted", async () => {
    await open({ ...ready, everyBotBoxed: false });
    expect(text()).toContain("Works for ada@example.test, at https://studio.example.test.");
    expect(text()).toContain("The owner accepted that.");
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("gives every reason in words, with a switch only where one helps", async () => {
    const reasons: Record<OwnerHandoffBlock, string> = {
      off: "Off.", box_not_checked: "not checked yet", bots_outside_box: "outside a box", new_key_needed: "Place a new key", owner_changed: "--new-owner",
      clearing_previous_owner: "have not ended yet", sign_in_list_fixed: "Remove that list",
    };
    for (const [reason, words] of [...Object.entries(reasons), ["constructor", "cannot open this server now"]] as const) {
      await open(blocked(reason));
      expect(text(), reason).toContain(words);
      expect(toggle() !== null, reason).toBe(reason === "off");
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });

  it("offers to read again when the answer did not come", async () => {
    await open(refused(500));
    answer(ready);
    await click("Try again");
    expect(text()).toContain("Works for");
  });
});

describe("turning it on and off", () => {
  it("turns on without accepting anything, and accepts the risk only after a question", async () => {
    await open(blocked("off"));
    answer(blocked("bots_outside_box", false));
    await press(toggle());
    expect(sent()).toEqual([["POST", "/api/owner-handoff", { on: true }]]);
    await click("Turn on anyway…");
    expect(text()).toContain("Whoever has the key can sign in here as an admin");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click("Cancel");
    expect(sent()).toHaveLength(1);
    await click("Turn on anyway…");
    answer({ ...ready, everyBotBoxed: false });
    await click("Accept the risk");
    expect(sent()[1]).toEqual(["POST", "/api/owner-handoff", { on: true, acceptBotsOutsideBox: true }]);
    expect(text()).toContain("Works for");
  });

  it("tells another admin that only the owner can turn it on", async () => {
    await open(blocked("off"));
    answer(refused(403));
    answer(blocked("off"));
    await press(toggle());
    expect(host.querySelector("[role=alert]")?.textContent).toBe(t("ownerHandoff.ownerOnly"));
    expect(text()).not.toContain("internal words");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  });

  it("offers to sign out the browsers that the dashboard opened, and leaves this one and the others", async () => {
    await open(ready);
    answer(blocked("off"));
    answer({ current: "me", sessions: [{ id: "me", owner: "ada@example.test" }, { id: "one", owner: "ada@example.test" }, { id: "two", owner: "ada@example.test" }, { id: "phone" }] });
    await press(toggle());
    expect(text()).toContain("Browsers that the dashboard signed in: 2");
    answer({ ok: true });
    answer(refused(500));
    await click("Sign them out");
    expect(sent().slice(2)).toEqual([["DELETE", "/api/auth/sessions/one"], ["DELETE", "/api/auth/sessions/two"]]);
    expect(text()).toContain("signed in: 1");
    expect(host.querySelector("[role=alert]")).toBeTruthy();
    answer(refused(404));
    await click("Sign them out");
    expect(host.querySelector("[role=status]")?.textContent).toBe("Signed out.");
    expect(buttons()).not.toContain("Sign them out");
  });

  it("points to the device list when the sign-ins cannot be read", async () => {
    await open(ready);
    answer(blocked("off"));
    answer(refused(500));
    await press(toggle());
    expect(text()).toContain("Phone & devices");
  });
});
