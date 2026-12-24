import { describe, expect, it } from "vitest";

import { promptWithDataContext } from "../shared/data-context.ts";
import { skillCommandTurnText } from "../shared/skill-command.ts";
import { expandInsideCommand, expandMakeTurnText, expandSteeredCommand, parseMakeCommand } from "./make-command.ts";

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

  it("keeps the Data result on screen in front of the command", () => {
    const text = expandMakeTurnText(promptWithDataContext("/sheet these results", { cardId: "c_1" }));
    expect(text).toMatch(/^<data-context>.*<\/data-context>\n\nThe person used \/sheet for this request: these results/);
  });

  it("runs a skill named in the request inside the command", () => {
    const files = new Map([["weekly-report", "/skills/weekly-report/SKILL.md"]]);
    const skill = (part: string) => skillCommandTurnText(part, files, "/document /weekly-report for Q3", true);
    const text = expandMakeTurnText(expandInsideCommand("/document /weekly-report for Q3", skill));
    expect(text).toMatch(/^The person used \/document for this request: The user ran your weekly-report skill/);
    expect(text).toContain("Request: for Q3");
    expect(text).toContain("the document tool");
    expect(expandInsideCommand("/weekly-report for Q3", skill)).toMatch(/^The user ran your weekly-report skill/);
  });

  it("writes a command out when it joins a turn that already runs", () => {
    expect(expandSteeredCommand("/sheet monthly budget", { agents: true })).toContain("the sheet tool");
    expect(expandSteeredCommand("/learn this", { agents: true, learn: true })).toContain("skill_manage");
    expect(expandSteeredCommand("/learn this", { agents: true })).toBe("/learn this");
    expect(expandSteeredCommand("/sheet x", { agents: false })).toBe("/sheet x");
  });
});
