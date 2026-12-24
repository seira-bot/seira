import { expect, it } from "vitest";

import type { GroupProblem } from "./plan.ts";
import { groupProblemText } from "./problem-text.ts";
import { groupProblems, checkProposal } from "./proposal.ts";

const task = (id: string, more: object = {}) => ({ id, title: id, instructions: "Do it.", job: "write", access: "write", writes: [`${id}/`], after: [], ...more });

it("says in one line what is wrong and where", () => {
  const text = (problem: GroupProblem) => groupProblemText(problem);
  expect(text({ code: "overlapping_writes", taskIds: ["a", "b"], paths: ["src/", "src/x.ts"] })).toBe('Tasks "a" and "b": both would change "src/x.ts".');
  expect(text({ code: "cycle", taskIds: ["a", "b"] })).toBe('Tasks "a", "b": they wait for each other.');
  expect(text({ code: "level_not_allowed", taskId: "a", approvalMode: "full" })).toContain('"full"');
  for (const problem of groupProblems([task("a", { writes: [] }), task("b", { after: ["b"] }), task("c", { job: "research" })] as never)) expect(text(problem)).toMatch(/^Tasks? "[abc]".*[^.]\.$/);
});

it("says which field of a proposal is wrong", () => {
  const parsed = checkProposal({ tasks: [{ ...task("a"), models: [{ model: "opus" }], extra: 1 }] });
  expect(parsed.ok).toBe(false);
  if (!parsed.ok) expect(parsed.problems.map(groupProblemText).join("\n")).toContain("tasks");
});
