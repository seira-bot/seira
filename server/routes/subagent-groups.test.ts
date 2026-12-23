import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { ModelGrant } from "../subagent-groups/plan.ts";
import { createSubagentGroupRoutes } from "./subagent-groups.ts";
import type { RouteContext } from "./table.ts";

const saved = new Map<string, ModelGrant[]>([["ada", [{ instanceId: "removed" }]]]);
const left = new Set<string>();
const route = createSubagentGroupRoutes({
  person: (auth) => (auth.kind === "session" && !left.has(auth.session.id) ? auth.session.id : null), provider: (id) => id === "claude",
  grants: { get: (person) => saved.get(person) ?? [], set: (person, models) => { saved.set(person, models); } },
});
/** The person leaves while this body arrives. */
const LEAVES = { models: [] };
async function ask(method: string, body?: unknown, who: string | null = "ada") {
  let answer: { status: number; body: unknown } | undefined;
  const auth = (who ? { kind: "session", scopes: ["client"], session: { id: who } } : { kind: "loopback", scopes: [], trust: "service" }) as unknown as RequestAuth;
  await route({ req: {} as IncomingMessage, res: {} as ServerResponse, path: "/api/subagent-groups/models", method, auth, readBody: async () => { if (body === LEAVES) left.add(who!); return body; },
    json: (_res: unknown, status: number, sent: unknown) => { answer = { status, body: sent }; } } as unknown as RouteContext);
  return answer!;
}

it("keeps each person's own choice", async () => {
  expect(await ask("PUT", { models: [{ instanceId: "claude", model: "opus" }] }, "bo")).toEqual({ status: 200, body: { models: [{ instanceId: "claude", model: "opus" }] } });
  expect((await ask("GET")).body).toEqual({ models: [{ instanceId: "removed" }] });
  expect((await ask("PUT", { models: [{ instanceId: "removed" }, { instanceId: "claude" }] })).status).toBe(200);
  expect((await ask("PUT", { models: [] })).body).toEqual({ models: [] });
});

it("saves nothing for someone who left while the body arrived", async () => {
  await ask("PUT", { models: [{ instanceId: "claude" }] }, "cy");
  expect((await ask("PUT", LEAVES, "cy")).status).toBe(403);
  expect(saved.get("cy")).toEqual([{ instanceId: "claude" }]);
});

it("refuses what is nobody's own action, an unknown provider and an unknown field", async () => {
  for (const method of ["GET", "PUT"]) expect((await ask(method, { models: [] }, null)).status).toBe(403);
  for (const models of [[{ instanceId: "nowhere" }], [{ instanceId: "claude", effort: "high" }], "claude", undefined]) expect((await ask("PUT", { models })).status).toBe(400);
  expect((await ask("DELETE")).status).toBe(405);
});
