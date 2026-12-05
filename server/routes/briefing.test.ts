import { describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createBriefingRoutes } from "./briefing.ts";
import { PASS } from "./table.ts";

const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const GUEST: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };

function call(method: string, path: string, options: { auth?: RequestAuth; body?: unknown; available?: boolean; reply?: { status: number; body: unknown } } = {}) {
  const answers: Array<[number, unknown]> = [];
  const apply = vi.fn(async (_id: string, _action: string) => options.reply ?? { status: 200, body: { ok: true } });
  const view = vi.fn(() => ({ cards: [], summary: [] }));
  const route = createBriefingRoutes({ isOwner: (who) => who.scopes.includes("admin"), available: () => options.available ?? true, deck: { view, apply } as never });
  const done = route({
    req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, auth: options.auth ?? OWNER,
    json: ((_res: unknown, status: number, value: unknown) => { answers.push([status, value]); }) as never, readBody: (async () => options.body) as never,
  });
  return { done, answers, apply, view };
}

describe("the briefing routes", () => {
  it("answers the owner's GET with the deck", async () => {
    const one = call("GET", "/api/briefing");
    await one.done;
    expect(one.answers).toEqual([[200, { cards: [], summary: [] }]]);
  });
  it("answers 404 where there is no brief and 403 to a guest", async () => {
    const none = call("GET", "/api/briefing", { available: false });
    await none.done;
    expect(none.answers[0]![0]).toBe(404);
    const guest = call("POST", "/api/briefing/cards/c-1", { auth: GUEST, body: { action: "accept" } });
    await guest.done;
    expect(guest.answers[0]![0]).toBe(403);
    expect(guest.apply).not.toHaveBeenCalled();
  });
  it("hands an action to the deck and returns its answer, including a refusal", async () => {
    const ok = call("POST", "/api/briefing/cards/routine-9", { body: { action: "later" } });
    await ok.done;
    expect(ok.apply).toHaveBeenCalledWith("routine-9", "later");
    const refused = call("POST", "/api/briefing/cards/q-1", { body: { action: "accept" }, reply: { status: 409, body: { error: "no" } } });
    await refused.done;
    expect(refused.answers).toEqual([[409, { error: "no" }]]);
  });
  it("refuses an unknown action and a body that is not an object", async () => {
    for (const body of [{ action: "delete" }, {}, "accept", null, [1], { action: 3 }]) {
      const one = call("POST", "/api/briefing/cards/c-1", { body });
      await one.done;
      expect(one.answers[0]![0]).toBe(400);
      expect(one.apply).not.toHaveBeenCalled();
    }
  });
  it("passes other paths and methods on", async () => {
    for (const [method, path] of [["POST", "/api/briefing"], ["GET", "/api/briefing/cards/c-1"], ["POST", "/api/briefing/cards/a/b"], ["GET", "/api/other"]] as const) {
      await expect(call(method, path).done).resolves.toBe(PASS);
    }
  });
});
