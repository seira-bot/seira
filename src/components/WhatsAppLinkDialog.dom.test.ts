// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WhatsAppLinkControls } from "@/lib/whatsapp-link-fixture";

const { WhatsAppLinkDialog } = await import("./WhatsAppLinkDialog");

let host: HTMLDivElement;
let root: Root;
const body = () => document.body;
const text = () => document.body.textContent ?? "";
const buttons = () => [...document.body.querySelectorAll("button")].map((button) => button.textContent);

const baseLink = (over: Partial<WhatsAppLinkControls> = {}): WhatsAppLinkControls => ({
  method: "qr",
  setMethod: () => {},
  qrValue: "preview-link-0",
  qrSecondsLeft: 14,
  phone: "",
  setPhone: () => {},
  phoneInvalid: false,
  code: null,
  getCode: () => {},
  ...over,
});

async function show(link: WhatsAppLinkControls, onClose: () => void = () => {}, open = true) {
  await act(async () => { root.render(createElement(WhatsAppLinkDialog, { open, link, onClose })); });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the Link a number dialog", () => {
  it("shows nothing while closed", async () => {
    await show(baseLink(), () => {}, false);
    expect(body().querySelector("[role=dialog]")).toBeNull();
  });

  it("opens on the QR code with the three phone steps and the countdown", async () => {
    await show(baseLink());
    const dialog = body().querySelector("[role=dialog]");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(body().querySelector("#whatsapp-link-title")?.textContent).toBe("Link a number");
    expect(body().querySelector("[aria-label='QR code to scan'] svg")).not.toBeNull();
    expect(text()).toContain("New code in 14 s");
    expect(text()).toContain("In WhatsApp, tap Linked devices, then Link a device.");
    const pressed = [...body().querySelectorAll("[aria-pressed=true]")].map((node) => node.textContent);
    expect(pressed).toEqual(["Scan a QR code"]);
  });

  it("moves the focus into the dialog and closes on Escape and on Cancel", async () => {
    const onClose = vi.fn();
    await show(baseLink(), onClose);
    expect(body().querySelector("[role=dialog]")?.contains(document.activeElement)).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    [...body().querySelectorAll("button")].find((button) => button.textContent === "Cancel")?.click();
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps Tab inside the dialog", async () => {
    await show(baseLink());
    const controls = [...body().querySelectorAll<HTMLElement>("[role=dialog] button")];
    controls[controls.length - 1]?.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(controls[0]);
  });

  it("keeps Escape and Tab from reaching a window listener that was added before it opened", async () => {
    const onClose = vi.fn();
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    try {
      await show(baseLink(), onClose);
      const target = document.activeElement ?? document.body;
      for (const key of ["Escape", "Tab"]) {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(behind).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", behind);
    }
  });

  it("ignores Escape while a text composition is open", async () => {
    const onClose = vi.fn();
    await show(baseLink(), onClose);
    const target = document.activeElement ?? document.body;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("asks to switch to the code method", async () => {
    const setMethod = vi.fn();
    await show(baseLink({ setMethod }));
    [...body().querySelectorAll("button")].find((button) => button.textContent === "Use a code")?.click();
    expect(setMethod).toHaveBeenCalledWith("code");
  });

  it("asks for the phone number and sends it on Get code", async () => {
    const getCode = vi.fn();
    await show(baseLink({ method: "code", getCode }));
    expect(text()).toContain("Phone number");
    expect(text()).toContain("Link with phone number instead");
    expect(body().querySelector("[aria-label='QR code to scan']")).toBeNull();
    const form = body().querySelector("form");
    await act(async () => { form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(getCode).toHaveBeenCalledTimes(1);
  });

  it("says what is wrong with the number in an alert", async () => {
    await show(baseLink({ method: "code", phoneInvalid: true }));
    expect(body().querySelector("[role=alert]")?.textContent).toBe("Enter the number with its country code.");
    expect(body().querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("shows the code in two groups of four with a Copy button, and reads it one character at a time", async () => {
    await show(baseLink({ method: "code", phone: "+1 555 010 0100", code: "K7QD-2PXM" }));
    expect(text()).toContain("K7QD-2PXM");
    expect(body().querySelector("[role=img]")?.getAttribute("aria-label")).toBe("K 7 Q D , 2 P X M");
    expect(buttons()).toContain("Copy");
  });

  it("never names the engine, a process, a port, a session or an internal id", async () => {
    for (const link of [baseLink(), baseLink({ method: "code" }), baseLink({ method: "code", code: "K7QD-2PXM", phone: "+1 555 010 0100" }), baseLink({ method: "code", phoneInvalid: true })]) {
      await show(link);
      expect(text()).not.toMatch(/engine|sidecar|binary|process|session|\bJID\b|device id|\bport\b|server|whatsmeow|seira-wa/i);
    }
  });
});
