import { describe, expect, it } from "vitest";

import { parseConfigPatch, parseStoredConfig, skillReviewEnabled } from "./config.ts";
import { reviewPatch, reviewSetting } from "./skill-review-settings.ts";

describe("skill review options", () => {
  it("keeps old writes partial and needs authoring for automatic reviews", () => {
    const old = reviewPatch(reviewSetting.parse({ enabled: true, steps: 9 }));
    expect(old).toEqual({ features: { skillReview: true, skillReviewSteps: 9 } });
    expect(skillReviewEnabled(parseStoredConfig({}))).toBe(false);
    expect(skillReviewEnabled(parseStoredConfig({ features: { ...old.features, skillAuthoring: false } }))).toBe(false);
  });

  it("keeps false and zero on both settings paths", () => {
    const patch = reviewPatch(reviewSetting.parse({ enabled: true, suggest: false, corrections: false, dailyLimit: 0, scope: "project" }));
    expect(patch.features).toEqual({
      skillReview: true, skillReviewSuggest: false, skillReviewCorrections: false, skillReviewDailyLimit: 0, skillReviewScope: "project",
    });
    expect(parseConfigPatch(patch)).toEqual(patch);
    expect(parseStoredConfig(patch).features).toEqual(patch.features);
  });

  it.each([-1, 0.5, 101, "3"])("rejects an invalid daily limit %s", (value) => {
    expect(reviewSetting.safeParse({ enabled: true, dailyLimit: value }).success).toBe(false);
    expect(() => parseConfigPatch({ features: { skillReviewDailyLimit: value } })).toThrow();
  });

  it("rejects a sharing mode as a learning scope", () => {
    expect(() => parseConfigPatch({ features: { skillReviewScope: "team" } })).toThrow();
  });
});
