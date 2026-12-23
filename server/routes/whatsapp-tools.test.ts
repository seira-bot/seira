import { expect, it, vi } from "vitest";

import type { WhatsAppCaller } from "../whatsapp/agent-tools.ts";
import { PASS } from "./table.ts";
import { createWhatsAppToolRoutes, type WhatsAppToolRouteContext } from "./whatsapp-tools.ts";

const caller: WhatsAppCaller = { bot: "b1", thread: "t1", turn: "t1 g1", fenced: true, person: false, active: () => true };

async function call(path: string, { enabled = true, method = "POST", body = { args: { text: "hi" } } as unknown, ok = true } = {}) {
  const tool = vi.fn(async (_name: string, _caller: WhatsAppCaller, _args: Record<string, unknown>) => ok ? { ok: true as const, text: "Sent." } : { ok: false as const, error: "No." });
  const answers: [number, unknown][] = [];
  const result = await createWhatsAppToolRoutes({ enabled: () => enabled, host: { tool } })({
    method, path, res: {} as WhatsAppToolRouteContext["res"], json: ((_res: unknown, status: number, value: unknown) => void answers.push([status, value])) as WhatsAppToolRouteContext["json"],
    readBody: async () => body, caller: () => caller,
  });
  return { result, answer: answers[0], calls: tool.mock.calls };
}

it.each(["reply", "send", "read", "handoff"])("gives %s the caller of the server and only the arguments of the body", async (name) => {
  const { answer, calls } = await call(`/api/internal/whatsapp/${name}`, { body: { args: { text: "hi" }, bot: "b2", thread: "t2", person: true } });
  expect(answer).toEqual([200, { text: "Sent." }]);
  expect(calls).toEqual([[`whatsapp_${name}`, caller, { text: "hi" }]]);
});

it("passes other paths on, and refuses without the preview, with another method or without arguments", async () => {
  expect((await call("/api/internal/whatsapp/other")).result).toBe(PASS);
  const path = "/api/internal/whatsapp/send";
  for (const [options, status] of [[{ enabled: false }, 404], [{ method: "GET" }, 405], [{ body: {} }, 400], [{ body: { args: [] } }, 400], [{ body: null }, 400]] as const) {
    const { answer, calls } = await call(path, options);
    expect([answer?.[0], calls.length]).toEqual([status, 0]);
  }
  expect((await call(path, { ok: false })).answer).toEqual([409, { error: "No." }]);
});
