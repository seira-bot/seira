import { describe, expect, it } from "vitest";

import { formatLinkCode, linkSecondsLeft, normalizeLinkPhone, spokenLinkCode } from "./whatsapp-link";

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

describe("linkSecondsLeft", () => {
  it("counts whole seconds down to 1", () => {
    expect(linkSecondsLeft(60_000, 0)).toBe(60);
    expect(linkSecondsLeft(60_000, 40_100)).toBe(20);
    expect(linkSecondsLeft(60_000, 59_999)).toBe(1);
    expect(linkSecondsLeft(60_000, 70_000)).toBe(1);
  });
});
