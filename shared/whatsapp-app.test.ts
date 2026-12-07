import { describe, expect, it } from "vitest";

import {
  advanceWhatsAppInstall, startWhatsAppInstall, whatsappInstallShare, whatsappNotInstalled, whatsappPreviewFromEnv,
  type WhatsAppInstall,
} from "./whatsapp-app";

const run = (state: WhatsAppInstall, ticks: number, stepMb = 5): WhatsAppInstall => Array.from({ length: ticks }).reduce<WhatsAppInstall>((current) => advanceWhatsAppInstall(current, stepMb), state);

describe("WhatsApp install steps", () => {
  it("starts at the beginning of the download", () => {
    expect(startWhatsAppInstall(14)).toEqual({ phase: "installing", step: "download", doneMb: 0, totalMb: 14 });
  });

  it("adds to the download, then moves through Check and Start to installed", () => {
    const started = startWhatsAppInstall(14);
    expect(run(started, 1)).toMatchObject({ step: "download", doneMb: 5 });
    expect(run(started, 3)).toMatchObject({ step: "check", doneMb: 14 });
    expect(run(started, 4)).toMatchObject({ step: "start" });
    expect(run(started, 5)).toEqual({ phase: "installed" });
  });

  it("never reports more than the total size", () => {
    expect(run(startWhatsAppInstall(14), 1, 100)).toMatchObject({ step: "check", doneMb: 14 });
  });

  it("leaves a card that is not installing as it is", () => {
    const idle = whatsappNotInstalled();
    expect(advanceWhatsAppInstall(idle, 5)).toBe(idle);
    const failed: WhatsAppInstall = { phase: "failed", reason: "download", totalMb: 14 };
    expect(advanceWhatsAppInstall(failed, 5)).toBe(failed);
  });

  it("measures the share of the download that is done", () => {
    expect(whatsappInstallShare(whatsappNotInstalled())).toBe(0);
    expect(whatsappInstallShare({ phase: "installing", step: "download", doneMb: 7, totalMb: 14 })).toBe(0.5);
    expect(whatsappInstallShare({ phase: "installing", step: "start", doneMb: 14, totalMb: 14 })).toBe(1);
    expect(whatsappInstallShare({ phase: "installing", step: "download", doneMb: 3, totalMb: 0 })).toBe(0);
    expect(whatsappInstallShare({ phase: "installed" })).toBe(1);
  });
});

describe("WhatsApp preview switch", () => {
  it("is on only for the value 1", () => {
    expect(whatsappPreviewFromEnv({ SEIRA_WHATSAPP_PREVIEW: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes"]) expect(whatsappPreviewFromEnv({ SEIRA_WHATSAPP_PREVIEW: value })).toBe(false);
  });
});
