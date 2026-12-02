import { describe, expect, it } from "vitest";
import { failedTests, flakyCandidates, markdownCell } from "./flaky-candidates.mjs";

const ESC = String.fromCharCode(27);
const stamp = "2026-11-30T18:21:03.1234567Z";

describe("failedTests", () => {
  it("removes the timestamp and the colour codes", () => {
    const log = `${stamp} ${ESC}[31m FAIL ${ESC}[39m  server/a.e2e.test.ts > suite > does a thing`;
    expect(failedTests(log)).toEqual([{ file: "server/a.e2e.test.ts", test: "suite > does a thing" }]);
  });

  it("removes a duration suffix", () => {
    expect(failedTests(`${stamp}  FAIL  ui/b.test.tsx > slow one 1234ms`)).toEqual([{ file: "ui/b.test.tsx", test: "slow one" }]);
  });

  it("keeps a repeated test once", () => {
    const line = `${stamp}  FAIL  server/a.test.ts > s > t`;
    expect(failedTests(`${line}\n${line}\n${stamp}  FAIL  server/a.test.ts > s > u`)).toHaveLength(2);
  });

  it("ignores a line without a test name or without a test file", () => {
    const log = [`${stamp}  FAIL  server/a.test.ts`, `${stamp}  FAIL  server/a.ts > s > t`, `${stamp} FAIL tests 1`].join("\n");
    expect(failedTests(log)).toEqual([]);
  });
});

type FailedRecord = { file: string; test: string; run: number; attempt: number; sha: string; at: string };
const record = (over: Partial<FailedRecord>): FailedRecord => ({ file: "f.test.ts", test: "t", run: 1, attempt: 1, sha: "a", at: "2026-11-01T00:00:00Z", ...over });

describe("flakyCandidates", () => {
  it("leaves out a test seen on one commit only", () => {
    expect(flakyCandidates([record({}), record({ run: 2 })])).toEqual([]);
  });

  it("keeps a test seen on two commits", () => {
    const found = flakyCandidates([record({}), record({ run: 2, sha: "b" })]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ file: "f.test.ts", test: "t", commits: 2 });
  });

  it("sorts by commit count, then by last seen", () => {
    const found = flakyCandidates(
      [
        record({ test: "old", sha: "a", at: "2026-11-01T00:00:00Z" }),
        record({ test: "old", sha: "b", at: "2026-11-02T00:00:00Z" }),
        record({ test: "new", sha: "a", at: "2026-11-05T00:00:00Z" }),
        record({ test: "new", sha: "b", at: "2026-11-06T00:00:00Z" }),
        record({ test: "many", sha: "a" }),
        record({ test: "many", sha: "b" }),
        record({ test: "many", sha: "c" }),
      ],
    );
    expect(found.map((item) => item.test)).toEqual(["many", "new", "old"]);
    expect(found[1]!.lastSeen).toBe("2026-11-06T00:00:00Z");
  });

  it("flags a test that is on the retry list", () => {
    const records = [record({}), record({ sha: "b" })];
    const listed = [{ file: "f.test.ts", test: "t" }];
    expect(flakyCandidates(records, { listed })[0]!.listed).toBe(true);
    expect(flakyCandidates(records, { listed: [{ file: "f.test.ts", test: "other" }] })[0]!.listed).toBe(false);
  });

  it("lists each run id once, in ascending order", () => {
    const found = flakyCandidates([record({ run: 9, sha: "a" }), record({ run: 3, sha: "b" }), record({ run: 9, sha: "a", attempt: 2 })]);
    expect(found[0]!.runs).toEqual([3, 9]);
  });

  it("honours a lower minimum", () => {
    expect(flakyCandidates([record({})], { minCommits: 1 })).toHaveLength(1);
  });
});

describe("markdownCell", () => {
  it("escapes backslashes and pipes", () => {
    expect(markdownCell(String.raw`a | b \ c \| d`)).toBe(String.raw`a \| b \\ c \\\| d`);
  });
});
