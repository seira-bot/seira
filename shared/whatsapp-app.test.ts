import { describe, expect, it } from "vitest";

import { whatsappInstallShare, whatsappPreviewFromEnv } from "./whatsapp-app";

describe("WhatsApp install steps", () => {
  it("measures the share of the download that is done", () => {
    expect(whatsappInstallShare({ phase: "idle", totalMb: 14 })).toBe(0);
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
