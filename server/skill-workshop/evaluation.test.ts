import { describe, expect, it } from "vitest";
import { evaluate } from "./evaluation.ts";

const report = {
  input: "Summarize the votes this week.", shouldTrigger: true, required: ["Decision 1", "Decision 2", "5 points"],
  baseline: "Decision 1, decision 2, 8 points.", candidate: "Decision 1, decision 2, 5 points.",
};
const nearMiss = { input: "Define a vote.", shouldTrigger: false, required: [], baseline: "", candidate: "" };

describe("offline skill comparison", () => {
  it("needs an actual improvement and complete positive and negative coverage", () => {
    const samples = [report, nearMiss];
    const expected = { baselinePassed: 1, candidatePassed: 2, total: 2, regressions: [], improved: true };
    expect(evaluate(samples)).toEqual(expected);
    expect(evaluate(samples)).toEqual(expected);
    expect(evaluate([]).improved).toBe(false);
    expect(evaluate([report]).improved).toBe(false);
    expect(evaluate([report, report, nearMiss]).improved).toBe(false);
    expect(evaluate([{ ...report, baseline: report.candidate }, nearMiss]).improved).toBe(false);
    expect(evaluate([{ ...report, baseline: "", required: [] }, nearMiss]).improved).toBe(false);
  });

  it("rejects a shorter weekly report if it drops an existing decision", () => {
    const lost = { ...report, candidate: "Decision 1, 5 points." };
    expect(evaluate([lost, nearMiss])).toMatchObject({ regressions: ["case-1"], improved: false });
    const wrongNumber = { ...report, candidate: "Decision 1, decision 20, 15 points." };
    expect(evaluate([wrongNumber, nearMiss]).candidatePassed).toBe(1);
  });

  it("fails if the candidate fires for a near miss", () => {
    expect(evaluate([report, { ...nearMiss, candidate: "A report" }])).toMatchObject({
      regressions: ["case-2"], improved: false,
    });
  });
});
