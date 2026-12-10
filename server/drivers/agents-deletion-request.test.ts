import { describe, expect, it } from "vitest";
import { deletionRequest } from "./agents-deletion-request.ts";

describe("a propose_bot_deletion call", () => {
  it("asks to delete a bot when it names only a bot", () => {
    expect(deletionRequest({ bot_id: "b1", reason: "done" })).toEqual({ body: { targetBotId: "b1", reason: "done" }, subject: "the requested bot deletion" });
  });

  it("asks to remove a department when it names only a department", () => {
    expect(deletionRequest({ department: "Sales", reason: "empty" })).toEqual({ body: { department: "Sales", reason: "empty" }, subject: "the requested department removal" });
  });

  it("passes both on when it names both, so the server can refuse the pair", () => {
    expect(deletionRequest({ department: "Sales", bot_id: "b1" }).body).toEqual({ department: "Sales", targetBotId: "b1", reason: undefined });
  });

  it("treats a blank department as no department", () => {
    expect(deletionRequest({ department: "  ", bot_id: "b1" })).toEqual({ body: { targetBotId: "b1", reason: undefined }, subject: "the requested bot deletion" });
  });
});
