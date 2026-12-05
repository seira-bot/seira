// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WhatsAppInstall } from "../../shared/whatsapp-app";
import { useWhatsAppInstallFixture, type WhatsAppInstallControls } from "./whatsapp-install-fixture";

let host: HTMLDivElement;
let root: Root;
let controls: WhatsAppInstallControls;

function Probe() {
  controls = useWhatsAppInstallFixture(14);
  return null;
}

const TICK_MS = 450;
const ticks = async (count: number) => {
  for (let index = 0; index < count; index += 1) await act(async () => { await vi.advanceTimersByTimeAsync(TICK_MS); });
};
const phase = (): WhatsAppInstall["phase"] => controls.state.phase;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(Probe)));
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("the WhatsApp install fixture", () => {
  it("starts not installed", () => {
    expect(controls.state).toEqual({ phase: "idle", totalMb: 14 });
  });

  it("fails the first try in the download, and finishes the second", async () => {
    await act(async () => controls.install());
    expect(phase()).toBe("installing");
    await ticks(10);
    expect(controls.state).toEqual({ phase: "failed", reason: "download", totalMb: 14 });

    await act(async () => controls.install());
    await ticks(20);
    expect(controls.state).toEqual({ phase: "installed" });
  });

  it("goes straight to Checking when a file is chosen", async () => {
    await act(async () => controls.installFromFile());
    expect(controls.state).toMatchObject({ phase: "installing", step: "check" });
    await ticks(3);
    expect(controls.state).toEqual({ phase: "installed" });
  });
});
