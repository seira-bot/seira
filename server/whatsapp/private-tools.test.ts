import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { createPrivateTools, isWhatsAppTool } from "./private-tools.ts";

const base = { eventId: "e", provider: "claude", createdAt: "2027-01-01T00:00:00Z", threadId: "t1", turnId: "x" };
const started = (title: string, input: string | undefined, itemId: string | undefined = "i1", threadId = "t1") =>
  ({ ...base, threadId, type: "item.started", itemType: "tool", title, input, summary: "words", itemId, raw: { source: "s", payload: "words" } }) as RuntimeEvent;
const completed = (itemId = "i1", threadId = "t1") => ({ ...base, threadId, type: "item.completed", itemType: "tool", ok: true, output: "words", itemId, raw: { source: "s", payload: "words" } }) as RuntimeEvent;

describe("the words of WhatsApp tools", () => {
  it.each(["mcp__agents__whatsapp_read", "agents__whatsapp_send", "agents_whatsapp_reply", "whatsapp_handoff", "agents/whatsapp_read", "agents.whatsapp_read"])("go from a call named %s, and its name and end stay", (title) => {
    const tools = createPrivateTools(() => false);
    const start = tools.clean(started(title, "words")), end = tools.clean(completed());
    expect(JSON.stringify([start, end])).not.toContain("words");
    expect(start).toMatchObject({ type: "item.started", title });
    expect(end).toMatchObject({ type: "item.completed", ok: true });
    expect(tools.hides("t1", "i1", undefined, undefined)).toBe(true);
    expect((tools.clean({ ...base, type: "item.output", itemType: "tool", itemId: "i1", text: "words" } as RuntimeEvent) as { text: string }).text).toBe("");
  });

  it("go from a call through the short tool list, which then reads as the tool that ran", () => {
    const tools = createPrivateTools(() => false);
    expect(tools.clean(started("mcp__agents__use_tool", '{"name":"whatsapp_send","arguments":{"text":"words"}}'))).toMatchObject({ title: "whatsapp_send" });
    expect(JSON.stringify(tools.clean(completed()))).not.toContain("words");
  });

  it("stay for every other call, also one that names a WhatsApp tool in its arguments", () => {
    const tools = createPrivateTools(() => false);
    for (const event of [started("Bash", "echo whatsapp_send"), started("mcp__agents__use_tool", '{"name":"list_bots","arguments":{"q":"whatsapp_send"}}'), completed()]) expect(tools.clean(event)).toBe(event);
    expect(tools.hides("t1", "i1", "Bash", { command: "whatsapp_send" })).toBe(false);
    expect(isWhatsAppTool("my_whatsapp_reader")).toBe(false);
  });

  it("go from every call in the conversation of a chat", () => {
    const tools = createPrivateTools((threadId) => threadId === "t1");
    expect(JSON.stringify([tools.clean(started("tool", "words")), tools.clean(completed("never-seen"))])).not.toContain("words");
    const other = completed("never-seen", "t2");
    expect(tools.clean(other)).toBe(other);
  });

  it("are not saved by the hook of the engine, also when the call was not seen", () => {
    const tools = createPrivateTools(() => false);
    expect(tools.hides("t9", "i9", "mcp__agents__whatsapp_read", {})).toBe(true);
    expect(tools.hides("t9", "i9", "mcp__agents__use_tool", { name: "whatsapp_read" })).toBe(true);
  });
});
