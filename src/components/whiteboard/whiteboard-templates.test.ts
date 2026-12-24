import { expect, it } from "vitest";

import { applyWrite } from "../../../server/whiteboards/validate";
import { boardIssues } from "../../../shared/whiteboard-issues";
import type { WhiteboardElement } from "../../../shared/whiteboard";
import { templateElements } from "./whiteboard-templates";

it.each(["flow", "ideas", "plan"] as const)("makes a %s page that the server takes and that has no layout problem", (template) => {
  const ops = templateElements(template).map((element) => ({ op: "add", element }));
  const done = applyWrite(
    { ops }, { elements: new Map(), pages: [{ id: "p1", name: "Page 1", at: 1 }], pageCounts: new Map(), total: 0, nextE: 1 }, { actor: { kind: "person", id: "ana" }, now: 1 },
  );
  if (!done.ok) throw new Error(JSON.stringify(done));
  const elements = done.applied.upserts as WhiteboardElement[];
  expect(elements).toHaveLength(ops.length);
  const filled = elements.map((el) => ("hint" in el && el.hint ? { ...el, text: el.hint } : el) as WhiteboardElement);
  expect(boardIssues(filled).issues).toEqual([]);
});
