import { z } from "zod";

export const skillReviewFields = {
  skillReview: z.boolean().optional(),
  skillReviewSteps: z.number().int().min(3).max(100).optional(),
  skillReviewSuggest: z.boolean().optional(),
  skillReviewCorrections: z.boolean().optional(),
  skillReviewDailyLimit: z.number().int().min(0).max(100).optional(),
  skillReviewScope: z.enum(["bot", "project"]).optional(),
};

export const reviewSetting = z.object({
  enabled: skillReviewFields.skillReview.unwrap(),
  steps: skillReviewFields.skillReviewSteps,
  suggest: skillReviewFields.skillReviewSuggest,
  corrections: skillReviewFields.skillReviewCorrections,
  dailyLimit: skillReviewFields.skillReviewDailyLimit,
  scope: skillReviewFields.skillReviewScope,
}).strict();

export function reviewPatch({ enabled, steps, suggest, corrections, dailyLimit, scope }: z.infer<typeof reviewSetting>) {
  return {
    features: {
      skillReview: enabled,
      ...(steps !== undefined && { skillReviewSteps: steps }),
      ...(suggest !== undefined && { skillReviewSuggest: suggest }),
      ...(corrections !== undefined && { skillReviewCorrections: corrections }),
      ...(dailyLimit !== undefined && { skillReviewDailyLimit: dailyLimit }),
      ...(scope !== undefined && { skillReviewScope: scope }),
    },
  };
}
