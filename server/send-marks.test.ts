import { expect, it } from "vitest";
import { markSend, sendMarks, takeSendMarks } from "./send-marks.ts";

it("the marks of a send are known by its thread and send id, once", () => {
  markSend("t", "send-1", { memoryUpkeep: false, waited: true });
  expect(takeSendMarks("other", "send-1")).toEqual({});
  expect(takeSendMarks("t", undefined)).toEqual({});
  expect(takeSendMarks("t", "send-1")).toEqual({ memoryUpkeep: false, waited: true });
  expect(takeSendMarks("t", "send-1")).toEqual({});
});

it("a line passes on its marks and nothing else", () => {
  expect(sendMarks({ waited: true, text: "hi" } as never)).toEqual({ waited: true });
  expect(sendMarks({ memoryUpkeep: false })).toEqual({ memoryUpkeep: false });
  expect(sendMarks(undefined)).toEqual({});
});
