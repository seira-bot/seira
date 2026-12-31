import { describe, expect, it } from "vitest";
import type { Bot, Message } from "@/state/store";
import { panelThreads } from "./panel-threads";

const said = (role: "user" | "bot") => ({ id: role, at: 1, role, kind: "text", text: "words" }) as unknown as Message;
const failure = { id: "f", at: 1, role: "bot", kind: "activity", text: "", tool: { name: "error: timed out", ok: false } } as unknown as Message;
const row = (messages: Message[] | undefined, extra: object = {}) => {
  const owner = { id: "nova", threadId: "other", name: "Nova", messages: [], tasks: [{ threadId: "t", title: "T", createdAt: 1, unread: true, ...extra }] } as unknown as Bot;
  return panelThreads(owner, { bots: [owner], messagesOf: () => messages })[0]!;
};

describe("a thread's unread answer", () => {
  it("is there once the thread finished with an answer, closed or not", () => {
    expect(row([said("user"), said("bot")])).toMatchObject({ status: "idle", unreadAnswer: true });
    expect(row([said("bot")], { closedBy: { botId: "nova" } })).toMatchObject({ status: "closed", unreadAnswer: true });
  });

  it("is not claimed while the messages are unknown or empty, since a failure would show only there", () => {
    expect(row(undefined)).toMatchObject({ unread: true, unreadAnswer: false });
    expect(row([])).toMatchObject({ unread: true, unreadAnswer: false });
    expect(row([said("user"), failure])).toMatchObject({ status: "failed", unreadAnswer: false });
  });

  it("is not there when the thread was read, still runs, waits, or ends with the person's own words", () => {
    expect(row([said("bot")], { unread: false }).unreadAnswer).toBe(false);
    expect(row([said("bot")], { busy: true }).unreadAnswer).toBe(false);
    expect(row([said("bot")], { activity: "waiting-on-you" }).unreadAnswer).toBe(false);
    expect(row([said("bot"), said("user")]).unreadAnswer).toBe(false);
  });
});
