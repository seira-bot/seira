import { describe, expect, it } from "vitest";
import { compact, merge } from "./maintenance.ts";
import type { Snapshot } from "./ledger.ts";

const header = "---\nname: report\ndescription: Write a report.\n---\n";
const rules = "## Procedure\nKeep every decision.\n\n";
const example = "## Examples\n" + "A vote and its owner.\n".repeat(600);
const check = "## Verification\nCompare the count with the original.";
const report: Snapshot = {
  name: "report", sha256: "a".repeat(64), enabled: true, shared: false, skillMd: header + rules + example + check,
  references: [{ path: "references/detail-1.md", content: "Original content." }],
};

describe("a maintenance proposal", () => {
  it("preserves complete sections, original references, and every core step", () => {
    const result = compact(report);
    if ("error" in result) throw new Error(result.error);
    expect(result.skillMd).toContain(header + rules);
    expect(result.skillMd).toContain(check);
    expect(result.skillMd).toContain("references/detail-2.md");
    expect(result.skillMd.length).toBeLessThan(report.skillMd.length);
    expect(result.references).toEqual([...report.references, { path: "references/detail-2.md", content: example }]);
    expect(report.references).toHaveLength(1);
  });

  it("preserves fenced examples and refuses sections that depend on relative links", () => {
    const fenced = "## Examples\n~~~\n## Not a heading\n" + "Sample text.\n".repeat(40) + "~~~\n";
    const result = compact({ ...report, skillMd: header + rules + fenced + check });
    if ("error" in result) throw new Error(result.error);
    expect(result.references[1]?.content).toBe(fenced);
    const linked = example + "[Details](references/detail-1.md)\n";
    expect(compact({ ...report, skillMd: header + rules + linked + check })).toHaveProperty("error");
    expect(compact({ ...report, shared: true })).toHaveProperty("error");
  });

  it("splits oversized plain references at paragraph boundaries without losing bytes", () => {
    const appendix = "## Notes\n\n" + "Record the reviewer’s decision.\n\n".repeat(1300);
    const result = compact({ ...report, skillMd: header + rules + appendix + check });
    if ("error" in result) throw new Error(result.error);
    const moved = result.references.slice(1);
    expect(moved).toHaveLength(2);
    expect(moved.map((file) => file.content).join("")).toBe(appendix);
    for (const file of moved) {
      expect(Buffer.byteLength(file.content)).toBeLessThanOrEqual(32 * 1024);
      expect(result.skillMd).toContain(file.path);
    }
  });

  it("combines both rule sets without dropping references or changing the source", () => {
    const other: Snapshot = {
      ...report, name: "minutes", skillMd: header.replace("name: report", "name: minutes") + "Include the date.",
      references: [...report.references, { path: "references/more.md", content: "Check the date." }],
    };
    const result = merge(report, other);
    if ("error" in result) throw new Error(result.error);
    expect(result.skillMd).toContain(report.skillMd);
    expect(result.skillMd).toContain("Include the date.");
    expect(result.references).toEqual(other.references);
    expect(merge(report, { ...other, references: [{ path: report.references[0]!.path, content: "Conflict." }] })).toHaveProperty("error");
    expect(merge(report, report)).toHaveProperty("error");
  });
});
