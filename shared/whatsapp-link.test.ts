import { describe, expect, it } from "vitest";

import { formatLinkCode, normalizeLinkPhone, qrSecondsLeft, spokenLinkCode, WHATSAPP_QR_LIFETIME_S } from "./whatsapp-link";

describe("normalizeLinkPhone", () => {
  it("keeps the plus and the digits and drops spaces and dashes", () => {
    expect(normalizeLinkPhone("+1 (555) 010-0100")).toBe("+15550100100");
    expect(normalizeLinkPhone("  +44 20 7946 0000 ")).toBe("+442079460000");
  });

  it("refuses a number without a country code", () => {
    expect(normalizeLinkPhone("555 010 0100")).toBeNull();
    expect(normalizeLinkPhone("")).toBeNull();
  });

  it("refuses letters, a leading zero after the plus, and a wrong length", () => {
    expect(normalizeLinkPhone("+1 555 CALL NOW")).toBeNull();
    expect(normalizeLinkPhone("+0 555 010 0100")).toBeNull();
    expect(normalizeLinkPhone("+1234567")).toBeNull();
    expect(normalizeLinkPhone("+1234567890123456")).toBeNull();
  });
});

describe("formatLinkCode", () => {
  it("shows two groups of four in capitals", () => {
    expect(formatLinkCode("k7qd2pxm")).toBe("K7QD-2PXM");
    expect(formatLinkCode("K7QD-2PXM")).toBe("K7QD-2PXM");
    expect(formatLinkCode(" K7QD 2PXM ")).toBe("K7QD-2PXM");
  });

  it("returns null for any other length or character", () => {
    expect(formatLinkCode("K7QD2PX")).toBeNull();
    expect(formatLinkCode("K7QD2PXMA")).toBeNull();
    expect(formatLinkCode("K7QD*2PX")).toBeNull();
  });
});

describe("spokenLinkCode", () => {
  it("separates every character and the two groups", () => {
    expect(spokenLinkCode("K7QD-2PXM")).toBe("K 7 Q D , 2 P X M");
  });
});

describe("qrSecondsLeft", () => {
  it("counts down from the lifetime and stops at 1", () => {
    expect(qrSecondsLeft(0, 0)).toBe(WHATSAPP_QR_LIFETIME_S);
    expect(qrSecondsLeft(0, 6_400)).toBe(WHATSAPP_QR_LIFETIME_S - 6);
    expect(qrSecondsLeft(0, 60_000)).toBe(1);
  });
});
