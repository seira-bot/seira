// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { WhatsAppAgentRow } from "./WhatsAppAgentRow";

const fixture = vi.hoisted(() => ({ admin: true, api: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", () => ({ api: fixture.api }));

let host: HTMLDivElement;
let root: Root;
const row = () => host.querySelector('[data-panel-row="whatsapp-agent"]');
const mount = (botId = "scout") => flushSync(() => root.render(createElement(WhatsAppAgentRow, { botId })));

beforeEach(() => {
  setLocale("en");
  fixture.admin = true;
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the WhatsApp Agents entry in Bot Settings", () => {
  it("stays hidden when the preview route is off", async () => {
    fixture.api.mockRejectedValue(new ApiError("Not found.", 404));
    mount();
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout/whatsapp-agent", { signal: expect.any(AbortSignal) });
    await expect(fixture.api.mock.results[0]!.value).rejects.toMatchObject({ status: 404 });
    expect(row()).toBeNull();
  });

  it("stays hidden when the server does not offer WhatsApp Agents", async () => {
    fixture.api.mockResolvedValue({ available: false, state: "connected" });
    mount();
    await fixture.api.mock.results[0]!.value;
    expect(row()).toBeNull();
  });

  it.each([
    ["not_set_up", "Not set up"],
    ["waiting_first_message", "Waiting for your first message in WhatsApp"],
    ["connected", "Connected"],
    ["key_rejected", "WhatsApp did not accept the key"],
  ])("shows a plain status for %s", async (state, label) => {
    fixture.api.mockResolvedValue({ available: true, state, keyTail: "1234" });
    mount();
    expect(row()).toBeNull();
    await vi.waitFor(() => expect(row()?.textContent).toBe(`WhatsApp Agents${label}${state === "not_set_up" ? "Set up" : "Manage"}`));
  });

  it("does not ask for status without admin access", () => {
    fixture.admin = false;
    mount();
    expect(fixture.api).not.toHaveBeenCalled();
    expect(row()).toBeNull();
  });

  it("hides the previous bot's status while the new status loads", async () => {
    fixture.api.mockResolvedValueOnce({ available: true, state: "connected" });
    const next = Promise.withResolvers<{ available: boolean; state: string }>();
    fixture.api.mockReturnValueOnce(next.promise);
    mount();
    await vi.waitFor(() => expect(row()?.textContent).toBe("WhatsApp AgentsConnectedManage"));
    mount("reader");
    expect(row()).toBeNull();
    next.resolve({ available: true, state: "not_set_up" });
    await vi.waitFor(() => expect(row()?.textContent).toBe("WhatsApp AgentsNot set upSet up"));
  });
});
