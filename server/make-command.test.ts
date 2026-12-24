import { describe, expect, it } from "vitest";

import { expandMakeTurnText, parseMakeCommand } from "./make-command.ts";

describe("/document, /sheet and /whiteboard", () => {
  it.each(["document", "sheet", "whiteboard"] as const)("reads /%s with its request and names its tool", (kind) => {
    expect(parseMakeCommand(`/${kind} rival prices\nfor ten seats`)).toEqual({ kind, request: "rival prices\nfor ten seats" });
    expect(parseMakeCommand(`  /${kind.toUpperCase()} x`)).toEqual({ kind, request: "x" });
    const text = expandMakeTurnText(`/${kind} rival prices`);
    expect(text).toContain("rival prices");
    expect(text).toContain(`the ${kind} tool`);
  });

  it("asks when there is no request", () => {
    expect(expandMakeTurnText("/sheet")).toContain("Ask them");
  });

  it("leaves other text alone", () => {
    for (const text of ["document this", "/documents x", "see /sheet", "/burst x"]) expect(expandMakeTurnText(text)).toBe(text);
  });
});
