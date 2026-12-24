import { expect, it, vi } from "vitest";
import type { QuotaSwitchDeps } from "../quota-switch.ts";
import { takeSendMarks } from "../send-marks.ts";
import type { Message } from "../store.ts";

let made: QuotaSwitchDeps | undefined;
vi.mock("../quota-switch.ts", () => ({ createQuotaSwitch: (deps: QuotaSwitchDeps) => { made = deps; return {}; } }));
const { createQuotaSwitchHost } = await import("./quota-switch.ts");

it("a line sent again after a limit keeps what its first send asked, and a plain one asks nothing", async () => {
  const marks: unknown[] = [];
  createQuotaSwitchHost({
    startOrQueueDirectMessage: async (_botId: string, threadId: string, _text: string, _replyTo: unknown, sendId?: string) => { marks.push(takeSendMarks(threadId, sendId)); },
  } as unknown as Parameters<typeof createQuotaSwitchHost>[0]);
  const resend = (extra: Partial<Message>) => made!.resend("bot", "thread", { id: "m", at: 1, role: "user", kind: "text", text: "Hi", ...extra }, undefined, {});
  for (const extra of [{ waited: true }, { memoryUpkeep: false }, {}] as const) await resend(extra);
  expect(marks).toEqual([{ waited: true }, { memoryUpkeep: false }, {}]);
});
