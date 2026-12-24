import { expect, it } from "vitest";

import { modeRequestText } from "./composer-modes";

it("puts the mode's command in front of the words", () => {
  expect(modeRequestText("document", "one page on prices")).toBe("/document one page on prices");
  expect(modeRequestText("learn", "")).toBe("/learn");
  expect(modeRequestText("document", "/weekly-report for Q3")).toBe("/document /weekly-report for Q3");
  expect(modeRequestText("chat", "hello")).toBe("hello");
});

it("lets a command typed in full win over the mode", () => {
  for (const typed of ["/document prices", "/sheet monthly budget", "/burst research A and B", "/Learn this"]) expect(modeRequestText("document", typed)).toBe(typed);
});
