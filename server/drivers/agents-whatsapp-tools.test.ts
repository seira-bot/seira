import { expect, it } from "vitest";

import { agentsServerEnv, type AgentsConversation } from "../agents-turn.ts";
import type { ToolCallContext } from "./agents-call.ts";
import { availableTools, catalogProfileFromEnv, fullInputSchema } from "./agents-catalog.ts";
import { sendToolReceipt } from "./agents-timing.ts";
import { callWhatsAppTool, WHATSAPP_TOOL_NAMES } from "./agents-whatsapp-tools.ts";

const listed = (env: Record<string, string>) => availableTools(catalogProfileFromEnv({ SEIRA_BOT_ID: "b1", SEIRA_CHIEF_OF_STAFF: "1", ...env })).map((tool) => tool.name);
const whatsapp = (names: string[]) => names.filter((name) => name.startsWith("whatsapp"));

function recorder(status = true) {
  const calls: { path: string; body: unknown }[] = [];
  const client = { apiResponse: async (path: string, init: { body: string }) => { calls.push({ path, body: JSON.parse(init.body) }); return { ok: status, body: status ? { text: "done" } : { error: "No." } }; } };
  return { calls, context: { botId: "b1", threadId: "t1", client } as unknown as ToolCallContext };
}

it("lists only the tools of the one chat in its conversation, and none without a number", () => {
  expect(listed({ SEIRA_WHATSAPP: "chat" })).toEqual(["whatsapp_reply", "whatsapp_read", "whatsapp_handoff"]);
  expect(whatsapp(listed({ SEIRA_WHATSAPP: "holder" }))).toEqual(["whatsapp_send", "whatsapp_read", "whatsapp_handoff"]);
  expect(whatsapp(listed({}))).toEqual([]);
  expect(whatsapp(listed({ SEIRA_WHATSAPP: "1" }))).toEqual([]);
  for (const name of WHATSAPP_TOOL_NAMES) expect(fullInputSchema(name), name).toBeDefined();
});

it("reaches the server for a chat, and for the bot's own conversation only where a person can ask", () => {
  const conversation = (more: Partial<AgentsConversation>): AgentsConversation => ({ threadId: "t1", bot: { id: "b1" }, room: false,
    host: { skillAuthoring: false, sharedComputers: false, cloudHome: false, team: false, voiceNotes: false, x: false, research: false, imageGeneration: false, localVm: false }, ...more }) as AgentsConversation;
  const mode = (more: Partial<AgentsConversation>) => agentsServerEnv(conversation(more), { generation: "g", depth: 0, skillAuthoring: false }, () => "x", "http://x").SEIRA_WHATSAPP;
  expect([mode({ whatsapp: "holder" }), mode({ whatsapp: "holder", room: true }), mode({ whatsapp: "holder", botDriven: true }), mode({ whatsapp: "chat", botDriven: true }), mode({})]).toEqual(["holder", undefined, undefined, "chat", undefined]);
});

it("sends the arguments and names no bot or conversation", async () => {
  const { calls, context } = recorder();
  expect(await callWhatsAppTool("whatsapp_send", { to: "c_1", text: "hi" }, context)).toEqual({ text: "done" });
  expect(calls).toEqual([{ path: "/api/internal/whatsapp/send", body: { args: { to: "c_1", text: "hi" } } }]);
  expect(await callWhatsAppTool("whatsapp_read", { action: "chats" }, recorder(false).context)).toEqual({ text: "No.", isError: true });
});

it("keeps what a bot looked for and what went wrong out of the timing", async () => {
  const { calls, context } = recorder();
  await sendToolReceipt(context, "whatsapp_read", { action: "search", query: "private-words" }, 1, { ok: false, error: "private-words" });
  await sendToolReceipt(context, "session_search", { query: "other-words" }, 1, { ok: true });
  expect(JSON.stringify(calls[0])).not.toContain("private-words");
  expect(calls[0]!.body).toMatchObject({ name: "whatsapp_read", ok: false });
  expect(JSON.stringify(calls[1])).toContain("other-words");
});
