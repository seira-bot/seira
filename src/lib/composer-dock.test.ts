import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { coverAbove, messageBoxHeight, TRANSCRIPT_END_GAP, transcriptEndPad } from "./composer-dock";

const composer = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "components", "Composer.tsx"),
  "utf8",
);

describe("transcriptEndPad", () => {
  it("leaves 24px of clear space above the measured composer", () => {
    expect(TRANSCRIPT_END_GAP).toBe("1.5rem");
    expect(transcriptEndPad(72)).toBe("calc(72px + 1.5rem)");
  });

  it("ceils fractional heights so a subpixel composer cannot eat the gap", () => {
    expect(transcriptEndPad(71.2)).toBe("calc(72px + 1.5rem)");
  });

  it("does not go negative", () => {
    expect(transcriptEndPad(-4)).toBe("calc(0px + 1.5rem)");
  });

  it("uses a one-line empty-composer fallback, not the old two-row slot", () => {
    expect(transcriptEndPad(Number.NaN)).toBe("calc(64px + 1.5rem)");
  });

  it("keeps room for what the composer paints above its own box", () => {
    expect(transcriptEndPad(72, 32)).toBe("calc(72px + 32px + 1.5rem)");
  });

  it("leaves the gap alone when the composer paints nothing above itself", () => {
    expect(transcriptEndPad(72, 0)).toBe("calc(72px + 1.5rem)");
  });
});

describe("coverAbove", () => {
  it("is nothing without a fade band", () => {
    expect(coverAbove({ top: 500 }, undefined)).toBe(0);
  });

  it("counts how far the fade band reaches above the dock", () => {
    expect(coverAbove({ top: 500 }, { top: 468 })).toBe(32);
  });

  it("is nothing when the fade band stays inside the dock", () => {
    expect(coverAbove({ top: 500 }, { top: 520 })).toBe(0);
  });
});

describe("the composer's fade band", () => {
  it("paints above the composer, so the dock's own height does not cover it", () => {
    expect(composer).toMatch(/data-composer-fade/);
    expect(composer).toMatch(/data-composer-fade[^}]*bottom-full/);
  });
});

describe("messageBoxHeight", () => {
  it("leaves out what is stacked above the message box, so an open page is not squeezed by attachments", () => {
    expect(messageBoxHeight({ bottom: 900 }, { top: 840 })).toBe(60);
  });

  it("is zero without a message box, and never negative", () => {
    expect(messageBoxHeight({ bottom: 900 }, undefined)).toBe(0);
    expect(messageBoxHeight({ bottom: 900 }, { top: 910 })).toBe(0);
  });
});
