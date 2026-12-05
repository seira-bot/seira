// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WHATSAPP_QR_LIFETIME_S } from "../../shared/whatsapp-link";
import { useWhatsAppLinkFixture, type WhatsAppLinkControls } from "./whatsapp-link-fixture";

let host: HTMLDivElement;
let root: Root;
let link: WhatsAppLinkControls;
let isOpen = true;

function Probe() {
  link = useWhatsAppLinkFixture(isOpen);
  return null;
}

const render = async () => { await act(async () => { root.render(createElement(Probe)); }); };
const seconds = async (count: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(count * 1000); }); };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  isOpen = true;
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
