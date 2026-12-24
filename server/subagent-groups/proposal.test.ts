import { describe, expect, it } from "vitest";

import { checkProposal } from "./proposal.ts";

const task = (id: string, more: Record<string, unknown> = {}) => ({
  id, title: `Task ${id}`, instructions: "Do it.", job: "research", models: [{ provider: "claude", model: "opus" }], ...more,
});
const writer = (id: string, writes: string[], more: Record<string, unknown> = {}) => task(id, { job: "write", writes, ...more });
const problems = (...tasks: unknown[]) => {
  const result = checkProposal({ tasks });
  return result.ok ? [] : result.problems;
};

describe("a proposed group", () => {
  it("takes one to five tasks", () => {
    const five = ["a", "b", "c", "d", "e"].map((id) => task(id));
    expect(checkProposal({ tasks: five }).ok).toBe(true);
    expect(problems()).toMatchObject([{ code: "invalid", path: "tasks" }]);
    expect(problems(...five, task("f"))).toMatchObject([{ code: "invalid", path: "tasks" }]);
  });

  it("refuses fields it does not know, so a proposal cannot carry its own approval", () => {
    expect(checkProposal({ tasks: [task("a")], approved: true }).ok).toBe(false);
    expect(problems(task("a", { approved: true }))).toMatchObject([{ code: "invalid" }]);
    expect(checkProposal(null).ok).toBe(false);
  });

  it("refuses names that would show as something else in the preview", () => {
    for (const title of ["two\nlines", "a\u202egnp.exe", " ", "a\u2028b", "a\u2029b", "\u200b", "\u3164", "\u200d", "\u2800"]) expect(problems(task("a", { title }))).toMatchObject([{ code: "invalid", path: "tasks.0.title" }]);
    expect(problems(task("a", { title: "Fix it \u{1f469}\u200d\u{1f527} \u2764\ufe0f" }))).toEqual([]);
    expect(problems(task("a", { models: [{ model: "x", variant: "\u202eabc" }] }))).toMatchObject([{ code: "invalid" }]);
  });

  it("gives each job its own file access and refuses more", () => {
    const result = checkProposal({ tasks: [task("a"), task("b", { job: "review" }), writer("c", ["src"])] });
    expect(result.ok && result.tasks.map(({ access }) => access)).toEqual(["none", "read", "write"]);
    expect(problems(task("a", { job: "review", access: "write", writes: ["src"] }))).toEqual([{ code: "access_not_in_job", taskId: "a", job: "review", access: "write" }]);
    expect(problems(task("a", { writes: ["src"] }))).toEqual([{ code: "writes_without_access", taskId: "a" }]);
    expect(problems(task("a", { job: "write" }))).toEqual([{ code: "writes_missing", taskId: "a" }]);
  });
});

describe("prerequisites", () => {
  it("keeps the proposal's order and each prerequisite once", () => {
    const result = checkProposal({ tasks: [task("review", { after: ["api", "form", "api"] }), task("api"), task("form")] });
    expect(result.ok && result.tasks.map(({ id, after }) => [id, after])).toEqual([["review", ["api", "form"]], ["api", []], ["form", []]]);
  });

  it("refuses a repeated id and a prerequisite that is not in the group", () => {
    expect(problems(task("a"), task("a"))).toEqual([{ code: "duplicate_task", taskId: "a" }]);
    expect(problems(task("a", { after: ["z"] }))).toEqual([{ code: "unknown_prerequisite", taskId: "a", prerequisite: "z" }]);
  });

  it("names only the tasks in a cycle", () => {
    expect(problems(task("a", { after: ["a"] }))).toEqual([{ code: "cycle", taskIds: ["a"] }]);
    expect(problems(task("a", { after: ["c"] }), task("b", { after: ["a"] }), task("c", { after: ["b"] }), task("d", { after: ["c"] })))
      .toEqual([{ code: "cycle", taskIds: ["a", "b", "c"] }]);
  });
});

describe("write scopes", () => {
  it("refuses a path of which nothing can ever be brought into the folder", () => {
    for (const path of [".claude/skills/", ".github/", "api/.Mcp.json", ".factory/hooks.json"]) {
      expect(problems(writer("a", ["src/", path])), path).toEqual([{ code: "blocked_write_path", taskId: "a", path }]);
    }
    expect(problems(writer("a", ["."]))).toEqual([]);
  });

  it("accepts neighbours, also ones that share a prefix or have brackets", () => {
    expect(problems(writer("a", ["src/api", "src/api/v2"]), writer("b", ["src/api-docs", "app/[id].tsx"]))).toEqual([]);
  });

  it("refuses two writers in one place, also when one waits for the other", () => {
    expect(problems(writer("a", ["src"]), writer("b", ["src/form.ts"], { after: ["a"] })))
      .toEqual([{ code: "overlapping_writes", taskIds: ["a", "b"], paths: ["src", "src/form.ts"] }]);
    expect(problems(writer("a", ["docs"]), writer("b", ["."]))).toMatchObject([{ code: "overlapping_writes" }]);
  });

  it("compares names as a case-insensitive disk does", () => {
    for (const [one, other] of [["Src/API", "src/api/x.ts"], ["caf\u00e9", "cafe\u0301"], ["stra\u00dfe", "STRASSE"], ["stra\u00dfe", "STRA\u1e9eE"], ["strasse", "STRA\u1e9eE"], ["src/", "src"]]) {
      expect(problems(writer("a", [one!]), writer("b", [other!]))).toMatchObject([{ code: "overlapping_writes" }]);
    }
  });

  it("refuses a path that leaves the workspace, is a pattern, or that an OS reads as another", () => {
    for (const path of ["/etc", "../x", "a/../b", "a//b", "./a", "~1/x", "C:/x", "a\\b", "src/*", ".git/hooks", "sub/.GIT", "GIT~1", ".git.", ".git ", "a:b", ".g\u200cit", ".g\u034fit", ".git\ufe0f", "src\u3164", "a\ud800", "x\u2028y", "NUL", "aux/x", "con.txt", "COM\u00b9", "\uff0e\uff0e/x", "/"]) {
      expect(problems(writer("a", [path])), path).toEqual([{ code: "invalid_write_path", taskId: "a", path }]);
    }
  });
});
