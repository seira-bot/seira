import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");

describe("the server wires whiteboard and document pictures to conversation access", () => {
  it("gives the conversations of boards and documents to the visibility check", () => {
    const start = source.indexOf("createVisibilityHost({");
    expect(start).toBeGreaterThan(0);
    const call = source.slice(start, source.indexOf("});", start));
    expect(call).toMatch(/threadsReferencing,\s*boardThreads: pictureThreads\b/);
    expect(source).toContain("pictureThreads = (name: string): readonly string[] => [...boardThreadsOf(name), ...documentThreadsOf(name)]");
  });

  it("removes the boards and documents of a deleted conversation", () => {
    const start = source.indexOf('case "thread.deleted":');
    expect(start).toBeGreaterThan(0);
    expect(source.slice(start, start + 200)).toContain("dropWhiteboardsOf(change.threadId); dropDocumentsOf(change.threadId)");
  });
});
