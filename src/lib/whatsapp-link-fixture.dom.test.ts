// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WHATSAPP_QR_LIFETIME_S } from "../../shared/whatsapp-link";
import { useWhatsAppLinkFixture, WHATSAPP_FIXTURE_LINK_MS, type WhatsAppLinkControls } from "./whatsapp-link-fixture";

let host: HTMLDivElement;
let root: Root;
let link: WhatsAppLinkControls;
let isOpen = true;
// The preview links the number by itself after a while. Most tests turn that off so they can watch the QR code alone.
let linkAfterMs = Number.POSITIVE_INFINITY;

function Probe() {
  link = useWhatsAppLinkFixture(isOpen, linkAfterMs);
  return null;
}

const render = async () => { await act(async () => { root.render(createElement(Probe)); }); };
const seconds = async (count: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(count * 1000); }); };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  isOpen = true;
  linkAfterMs = Number.POSITIVE_INFINITY;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the link fixture", () => {
  it("starts on the QR code and counts down", async () => {
    expect(link.method).toBe("qr");
    expect(link.qrSecondsLeft).toBe(WHATSAPP_QR_LIFETIME_S);
    await seconds(6);
    expect(link.qrSecondsLeft).toBe(WHATSAPP_QR_LIFETIME_S - 6);
  });

  it("shows a new QR value when the lifetime ends", async () => {
    const first = link.qrValue;
    await seconds(WHATSAPP_QR_LIFETIME_S + 1);
    expect(link.qrValue).not.toBe(first);
    expect(link.qrSecondsLeft).toBeGreaterThan(WHATSAPP_QR_LIFETIME_S - 3);
  });

  it("keeps the QR value while the code method is chosen", async () => {
    await act(async () => link.setMethod("code"));
    const value = link.qrValue;
    await seconds(WHATSAPP_QR_LIFETIME_S * 2);
    expect(link.qrValue).toBe(value);
  });

  it("refuses a number without a country code and then gives a code for a valid one", async () => {
    await act(async () => link.setMethod("code"));
    await act(async () => link.setPhone("555 010 0100"));
    await act(async () => link.getCode());
    expect(link.phoneInvalid).toBe(true);
    expect(link.code).toBeNull();
    await act(async () => link.setPhone("+1 555 010 0100"));
    expect(link.phoneInvalid).toBe(false);
    await act(async () => link.getCode());
    expect(link.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  });

  it("forgets the number and the code when the dialog closes", async () => {
    await act(async () => link.setMethod("code"));
    await act(async () => link.setPhone("+1 555 010 0100"));
    await act(async () => link.getCode());
    isOpen = false;
    await render();
    expect(link.method).toBe("qr");
    expect(link.phone).toBe("");
    expect(link.code).toBeNull();
  });
});

describe("the step after linking", () => {
  const restart = async () => { await act(async () => root.unmount()); root = createRoot(host); await render(); };

  it("moves to who handles the number after the preview links it, from the QR code", async () => {
    linkAfterMs = WHATSAPP_FIXTURE_LINK_MS;
    await restart();
    expect(link.stage).toBe("link");
    await seconds(WHATSAPP_FIXTURE_LINK_MS / 1000 - 1);
    expect(link.stage).toBe("link");
    await seconds(2);
    expect(link.stage).toBe("who");
    expect(link.finish()?.phone).toBe("+1 555 0100 505");
  });

  it("waits for a code before it links, and links with the typed number", async () => {
    linkAfterMs = WHATSAPP_FIXTURE_LINK_MS;
    await restart();
    await act(async () => link.setMethod("code"));
    await seconds(WHATSAPP_FIXTURE_LINK_MS / 1000 * 3);
    expect(link.stage).toBe("link");
    await act(async () => link.setPhone("+44 20 7946 0000"));
    await act(async () => link.getCode());
    await seconds(WHATSAPP_FIXTURE_LINK_MS / 1000 + 1);
    expect(link.stage).toBe("who");
    expect(link.finish()?.phone).toBe("+44 20 7946 0000");
  });

  it("gives no number before the number is linked", async () => {
    expect(link.finish()).toBeNull();
  });

  it("starts on a department, All chats and Whoever is free, and is ready", async () => {
    expect(link.setup).toMatchObject({ choice: "department", scope: "all", pick: "free", name: "Corner shop" });
    expect(link.setupReady).toBe(true);
  });

  it("builds the number from what the person picked", async () => {
    linkAfterMs = 1000;
    await restart();
    await seconds(2);
    await act(async () => link.changeSetup({ name: " Night   desk ", choice: "bot", botId: "b3", scope: "new" }));
    const number = link.finish();
    expect(number?.name).toBe("Night desk");
    expect(number?.holders).toEqual([{ id: `${number?.id}-h1`, name: "Milo", kind: "bot", role: "answers", scope: "new" }]);
    expect(link.finish()?.id).not.toBe(number?.id);
  });

  it("leaves a number with nobody to handle it when the person leaves the step", async () => {
    linkAfterMs = 1000;
    await restart();
    await seconds(2);
    expect(link.finish(true)?.holders).toEqual([]);
  });

  it("is not ready when the chosen bot is gone, and starts over when the dialog closes", async () => {
    linkAfterMs = 1000;
    await restart();
    await seconds(2);
    await act(async () => link.changeSetup({ choice: "bot", botId: null }));
    expect(link.setupReady).toBe(false);
    isOpen = false;
    await render();
    expect(link.stage).toBe("link");
    expect(link.setup.choice).toBe("department");
  });
});
