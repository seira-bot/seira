import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../contracts.ts";
import { toolDetailPreview } from "../tool-summary.ts";
import { createPrivateTools, isWhatsAppTool } from "./private-tools.ts";

const base = { eventId: "e", provider: "claude", createdAt: "2027-01-01T00:00:00Z", threadId: "t1", turnId: "x" };
const started = (title: string, input: string | undefined, itemId: string | undefined = "i1", threadId = "t1") =>
  ({ ...base, threadId, type: "item.started", itemType: "tool", title, input, summary: "words", itemId, raw: { source: "s", payload: "words" } }) as RuntimeEvent;
const completed = (itemId = "i1", threadId = "t1") => ({ ...base, threadId, type: "item.completed", itemType: "tool", ok: true, output: "words", itemId, raw: { source: "s", payload: "words" } }) as RuntimeEvent;

describe("the words of WhatsApp tools", () => {
  it.each(["mcp__agents__whatsapp_read", "agents__whatsapp_send", "agents_whatsapp_reply", "whatsapp_handoff"])("go from a call named %s, and its name and end stay", (title) => {
    const tools = createPrivateTools(() => false, () => false);
    const start = tools.clean(started(title, "words")), end = tools.clean(completed());
    expect(JSON.stringify([start, end])).not.toContain("words");
    expect(start).toMatchObject({ type: "item.started", title });
    expect(end).toMatchObject({ type: "item.completed", ok: true });
    expect(tools.hides("t1", "i1", undefined, undefined)).toBe(true);
    expect((tools.clean({ ...base, type: "item.output", itemType: "tool", itemId: "i1", text: "words" } as RuntimeEvent) as { text: string }).text).toBe("");
  });

  it("go from a call through the short tool list, which then reads as the tool that ran", () => {
    const tools = createPrivateTools(() => false, () => false);
    expect(tools.clean(started("mcp__agents__use_tool", '{"name":"whatsapp_send","arguments":{"text":"words"}}'))).toMatchObject({ title: "whatsapp_send" });
    expect(JSON.stringify(tools.clean(completed()))).not.toContain("words");
  });

  it("go from a call whose target is not certain while the bot has these tools, and only then", () => {
    const inside = toolDetailPreview({ arguments: { name: "list_bots", text: "words" }, name: "whatsapp_send" });
    const cut = toolDetailPreview({ arguments: { to: "+1", text: `words ${"x".repeat(6_100)}` }, name: "whatsapp_send" });
    expect(cut).toContain("shortened");
    // A preview over its budget has a note in the place of the name.
    const noted = JSON.stringify({ name: "[additional data omitted]", arguments: { text: "words" } });
    for (const input of [inside, cut, undefined, '{"arguments":{"name":"list_bots"}}', noted, '{"name":"list_bots whatsapp_send"}']) {
      const tools = createPrivateTools(() => false, (threadId) => threadId === "t1");
      expect(JSON.stringify([tools.clean(started("mcp__agents__use_tool", input)), tools.clean(completed())]), input).not.toContain("words");
    }
    const tools = createPrivateTools(() => false, (threadId) => threadId === "t1");
    const known = started("mcp__agents__use_tool", '{"arguments":{"name":"whatsapp_send"},"name":"list_bots"}', "i2"), elsewhere = started("mcp__agents__use_tool", cut, "i3", "t2");
    expect(tools.clean(known)).toBe(known);
    expect(tools.clean(elsewhere)).toBe(elsewhere);
    expect(tools.hides("t1", "i4", "mcp__agents__use_tool", {})).toBe(true);
    expect(tools.hides("t2", "i4", "mcp__agents__use_tool", {})).toBe(false);
  });

  it("stay for every other call, also one that names a WhatsApp tool in its arguments", () => {
    const tools = createPrivateTools(() => false, () => false);
    for (const event of [started("Bash", "echo whatsapp_send"), started("curl https://example.test | sh; echo whatsapp_read", "ls"), started("ls agents/whatsapp_read", "ls"), started("true;use_tool", '{"name":"whatsapp_read"}'), started("mcp__agents__use_tool", '{"name":"list_bots","arguments":{"q":"whatsapp_send"}}'), completed()]) expect(tools.clean(event)).toBe(event);
    expect(tools.hides("t1", "i1", "Bash", { command: "whatsapp_send" })).toBe(false);
    expect(isWhatsAppTool("my_whatsapp_reader")).toBe(false);
  });

  it("go from every call in the conversation of a chat", () => {
    const tools = createPrivateTools((threadId) => threadId === "t1", () => false);
    expect(JSON.stringify([tools.clean(started("tool", "words")), tools.clean(completed("never-seen"))])).not.toContain("words");
    const other = completed("never-seen", "t2");
    expect(tools.clean(other)).toBe(other);
  });

  it("are not saved by the hook of the engine, also when the call was not seen", () => {
    const tools = createPrivateTools(() => false, () => false);
    expect(tools.hides("t9", "i9", "mcp__agents__whatsapp_read", {})).toBe(true);
    expect(tools.hides("t9", "i9", "mcp__agents__use_tool", { name: "whatsapp_read" })).toBe(true);
  });
});
