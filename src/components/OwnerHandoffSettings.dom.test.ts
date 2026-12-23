// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OwnerHandoffBlock } from "../../shared/owner-handoff";
import { setLocale, t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { Layer, useIsTopLayer } from "./Layer";
import { OwnerHandoffSettings } from "./OwnerHandoffSettings";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), api: fixture.api }));

const nobody = { current: "me", sessions: [{ id: "me" }] };
const held = { key: true, keyId: "k1", owner: "ada@example.test", address: "https://studio.example.test", everyBotBoxed: true };
const ready = { ...held, ready: true };
const blocked = (reason: string, everyBotBoxed = true) => ({ ...held, ready: false, blocked: reason, everyBotBoxed });
const refused = (status: number) => new ApiError("internal words", status, { error: "internal words" });
let host: HTMLDivElement;
let root: Root;

const answer = (value: unknown) => (value instanceof Error ? fixture.api.mockRejectedValueOnce(value) : fixture.api.mockResolvedValueOnce(value));
async function open(first: unknown, sought = false, ...more: unknown[]) {
  for (const one of [first, ...more]) answer(one);
  await act(async () => { root.render(createElement(OwnerHandoffSettings, { sought })); });
}
const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")].map((one) => one.textContent || one.getAttribute("aria-label"));
const toggle = () => host.querySelector<HTMLButtonElement>("[role=switch]");
const press = (target: HTMLElement | null | undefined) => act(async () => { expect(target).toBeTruthy(); target!.click(); });
const dialog = () => document.querySelector("[role=alertdialog]");
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (name: string) => press([...document.querySelectorAll("button")].find((one) => one.textContent === name));
const sent = () => fixture.api.mock.calls.filter(([, init]) => init?.method).map(([path, init]) => [init?.method ?? "GET", path, ...(init?.body ? [JSON.parse(init.body)] : [])]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset().mockResolvedValue(nobody);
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

describe("without a key", () => {
  it("is not there, also for an admin without a sign-in and on an older server", async () => {
    for (const first of [{ key: false }, refused(403), refused(404)]) {
      await open(first);
      expect(host.innerHTML).toBe("");
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });

  it("says that it is not available where the route is not there", async () => {
    await open(refused(404), true);
    expect(text()).toContain("This is not available here.");
  });

  it("says so to a person whom the search brought here", async () => {
    await open({ key: false }, true);
    expect(text()).toContain("No dashboard has a key to this server");
    expect(buttons()).toEqual([]);
  });
});

describe("with a key", () => {
  it("names the owner and the address in every state, and says that the risk was accepted", async () => {
    await open({ ...ready, everyBotBoxed: false });
    expect(text()).toContain("The dashboard can open this server.");
    expect(text()).toContain("The key is for ada@example.test, at https://studio.example.test.");
    expect(text()).toContain("The owner accepted that.");
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
    const { everyBotBoxed: _unsaid, ...older } = ready;
    await act(async () => root.unmount());
    root = createRoot(host);
    await open(older);
    expect(text()).not.toContain("The owner accepted that.");
  });

  it("gives every reason in words, and only the control that helps", async () => {
    const reasons: Record<OwnerHandoffBlock, [words: string, controls: string[]]> = {
      off: ["Off.", ["Open with one click"]], bots_outside_box: ["outside a box", ["Turn on anyway…"]], box_not_checked: ["not checked yet", []],
      new_key_needed: ["Place a new key", []], owner_changed: ["--new-owner", []], clearing_previous_owner: ["have not ended yet", []], sign_in_list_fixed: ["Remove that list", []],
    };
    for (const [reason, [words, controls]] of [...Object.entries(reasons), ["constructor", ["cannot open this server now", []]] as const]) {
      answer(blocked(reason));
      if (reason === "off") answer(nobody);
      await act(async () => { root.render(createElement(OwnerHandoffSettings)); });
      expect(text(), reason).toContain(words);
      expect(text(), reason).toContain("ada@example.test");
      expect(buttons(), reason).toEqual(controls);
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });

  it("looks again by itself while the state passes, and only then", async () => {
    await open(blocked("box_not_checked"));
    answer(ready);
    await wait(10_000);
    expect(text()).toContain("The dashboard can open this server.");
    await wait(30_000);
    expect(fixture.api).toHaveBeenCalledTimes(2);
  });

  it("offers to read again when the answer did not come", async () => {
    await open(refused(500));
    answer(ready);
    await click("Try again");
    expect(text()).toContain("The dashboard can open this server.");
  });
});

describe("accepting the risk", () => {
  const outside = blocked("bots_outside_box", false);

  it("comes only after a question that names the owner, and a double click does not answer it", async () => {
    await open(outside);
    await click("Turn on anyway…");
    expect(dialog()?.textContent).toContain("Whoever has the key can sign in here as an admin");
    expect(dialog()?.textContent).toContain("The key is for ada@example.test");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click("Accept the risk");
    await click("Cancel");
    expect(sent()).toEqual([]);
    expect(dialog()).toBeTruthy();
    await wait(600);
    await click("Cancel");
    expect(dialog()).toBeNull();
    expect(document.activeElement?.textContent).toBe("Turn on anyway…");
    expect(sent()).toEqual([]);
  });

  it("counts for the key in the question, and leaves the focus on the switch", async () => {
    await open(outside);
    await click("Turn on anyway…");
    await wait(600);
    answer({ ...ready, everyBotBoxed: false });
    await click("Accept the risk");
    expect(sent()).toEqual([["POST", "/api/owner-handoff", { on: true, acceptBotsOutsideBox: true, forKey: "k1" }]]);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("is a layer of its own above Settings, so Escape and Tab stay in the question", async () => {
    let settingsOnTop = () => false;
    const Settings = () => { settingsOnTop = useIsTopLayer(); return createElement(OwnerHandoffSettings); };
    answer(outside);
    await act(async () => { root.render(createElement(Layer, { modal: true, children: createElement(Settings) })); });
    expect(settingsOnTop()).toBe(true);
    await click("Turn on anyway…");
    expect(settingsOnTop()).toBe(false);
    await wait(600);
    await click("Cancel");
    expect(settingsOnTop()).toBe(true);
  });

  it("does not wait for an answer without an end", async () => {
    await open(outside);
    await click("Turn on anyway…");
    await wait(600);
    await click("Accept the risk");
    for (const [, init] of fixture.api.mock.calls) expect(init.timeoutMs).toBeGreaterThan(0);
  });

  it("says that another key is there by now", async () => {
    await open(outside);
    await click("Turn on anyway…");
    await wait(600);
    answer(refused(409));
    answer({ ...outside, keyId: "k2", owner: "bob@example.test" });
    await click("Accept the risk");
    expect(host.querySelector("[role=alert]")?.textContent).toBe(t("ownerHandoff.keyChanged"));
    expect(text()).toContain("bob@example.test");
    expect(dialog()).toBeNull();
  });

  it("shows no failure when only the answer was lost", async () => {
    await open(outside);
    await click("Turn on anyway…");
    await wait(600);
    answer(new Error("network"));
    answer({ ...ready, everyBotBoxed: false });
    await click("Accept the risk");
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });
});

describe("turning it on and off", () => {
  const two = { current: "me", sessions: [{ id: "one", owner: "ada@example.test" }, { id: "two", owner: "ada@example.test" }, { id: "me" }, { id: "phone" }] };

  it("turns on without accepting anything", async () => {
    await open(blocked("off"), false, nobody);
    answer(blocked("bots_outside_box", false));
    await press(toggle());
    expect(sent()).toEqual([["POST", "/api/owner-handoff", { on: true }]]);
    expect(buttons()).toEqual(["Turn on anyway…"]);
  });

  it("tells another admin that only the owner can turn it on", async () => {
    await open(blocked("off"), false, nobody);
    answer(refused(403));
    answer(blocked("off"));
    answer(nobody);
    await press(toggle());
    expect(host.querySelector("[role=alert]")?.textContent).toBe(t("ownerHandoff.ownerOnly"));
    expect(text()).not.toContain("internal words");
    expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  });

  it("offers to sign out the browsers that the dashboard opened, and leaves the others", async () => {
    await open(ready);
    answer(blocked("off"));
    answer(two);
    await press(toggle());
    expect(text()).toContain("Other browsers that the dashboard signed in: 2");
    expect(text()).not.toContain("this browser too");
    answer({ ok: true });
    answer(refused(500));
    await click("Sign them out");
    expect(sent().slice(1)).toEqual([["DELETE", "/api/auth/sessions/one"], ["DELETE", "/api/auth/sessions/two"]]);
    expect(text()).toContain("signed in: 1");
    expect(host.querySelector("[role=alert]")).toBeTruthy();
    answer(refused(404));
    await click("Sign them out");
    expect(host.querySelector("[role=status]")?.textContent).toBe("Signed out.");
    expect(buttons()).not.toContain("Sign them out");
    expect(document.activeElement).toBe(toggle());
  });

  it("makes that offer also when it was off already, and says that this browser stays", async () => {
    for (const reason of ["off", "new_key_needed", "bots_outside_box"]) {
      await open(blocked(reason), false, { ...two, current: "one" });
      expect(text(), reason).toContain("signed in: 1");
      expect(text(), reason).toContain("The dashboard signed in this browser too.");
      await act(async () => root.unmount());
      root = createRoot(host);
    }
    await open(blocked("off"), false, { current: "one", sessions: [two.sessions[0]] });
    expect(text()).toContain("The dashboard signed in this browser too.");
  });

  it("makes that offer, and shows no failure, when only the answer was lost", async () => {
    await open(ready);
    answer(new Error("network"));
    answer(blocked("off"));
    answer(two);
    await press(toggle());
    expect(host.querySelector("[role=alert]")).toBeNull();
    expect(buttons()).toContain("Sign them out");
  });

  it("drops a list of sign-ins that comes after it was turned on", async () => {
    let list!: (value: unknown) => void;
    answer(blocked("off"));
    fixture.api.mockReturnValueOnce(new Promise((resolve) => { list = resolve; }));
    await act(async () => { root.render(createElement(OwnerHandoffSettings)); });
    answer(ready);
    await press(toggle());
    await act(async () => list(two));
    expect(buttons()).not.toContain("Sign them out");
  });

  it("shows how it is when it did not work", async () => {
    await open(ready);
    answer(refused(500));
    answer(ready);
    await press(toggle());
    expect(host.querySelector("[role=alert]")?.textContent).toBe(t("ownerHandoff.failed"));
    expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  });

  it("stays, with the offer, when the key is gone by then", async () => {
    await open(ready);
    answer(refused(409));
    answer({ key: false });
    answer(two);
    await press(toggle());
    expect(text()).toContain("No dashboard has a key to this server");
    expect(buttons()).toContain("Sign them out");
  });

  it("points to the device list when it cannot tell which sign-ins are whose", async () => {
    for (const list of [refused(500), { sessions: two.sessions }]) {
      await open(blocked("off"), false, list);
      expect(text()).toContain("Phone & devices");
      expect(buttons()).not.toContain("Sign them out");
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });
});
