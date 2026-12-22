// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/state/store";
import { LimitReachedSettings } from "./LimitReachedSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const store = vi.hoisted(() => ({ dispatch: vi.fn(), state: { config: {} as Record<string, unknown> | null } }));
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => store }));

const put = vi.mocked(api);
let host: HTMLElement;
let root: Root;
const mount = async () => { await act(async () => { root.render(createElement(LimitReachedSettings)); }); };
const toggle = () => host.querySelector<HTMLButtonElement>("#continue-after-limit")!;

beforeEach(() => {
  put.mockReset();
  store.dispatch.mockReset();
  store.state.config = { continueAfterLimit: { enabled: true } };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("LimitReachedSettings", () => {
  it("shows the switch as the server has it, with what it does", async () => {
    await mount();
    expect(host.textContent).toContain("When a limit is reached");
    expect(toggle().getAttribute("aria-label")).toBe("Continue work after the limit resets");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector(`#${toggle().getAttribute("aria-describedby")}`)?.textContent).toContain("You can cancel it in the chat.");
  });

  it("saves the other value and takes the server's answer", async () => {
    const config = { continueAfterLimit: { enabled: false } };
    put.mockResolvedValueOnce(config);
    await mount();
    await act(async () => { toggle().click(); });
    expect(put).toHaveBeenCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ continueAfterLimit: { enabled: false } }) });
    expect(store.dispatch).toHaveBeenCalledWith({ type: "configStatus", config });
  });

  it("says why a change was not saved, and leaves the switch as it was", async () => {
    put.mockRejectedValueOnce(new Error("Only an admin can change this."));
    await mount();
    await act(async () => { toggle().click(); });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("Only an admin can change this.");
    expect(store.dispatch).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("stays away on a server that does not have the setting", async () => {
    store.state.config = {};
    await mount();
    expect(host.innerHTML).toBe("");
  });
});
