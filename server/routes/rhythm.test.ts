import { describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createRhythmRoutes } from "./rhythm.ts";
import { PASS } from "./table.ts";

const OWNER: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const GUEST: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const VIEW = { daysCounted: 6, daysLeft: 0, heatmap: [], today: "-" };

function call(method: string, options: { auth?: RequestAuth; view?: unknown; morning?: unknown } = {}) {
  const answers: Array<[number, unknown]> = [];
  const forget = vi.fn();
  const view = "view" in options ? options.view : VIEW;
  const route = createRhythmRoutes({ isOwner: (who) => who.scopes.includes("admin"), rhythm: { view: () => view, forget } as never, morning: () => options.morning as never });
  const done = route({
    req: {} as never, res: {} as never, url: new URL("http://x/api/rhythm"), path: "/api/rhythm", method, auth: options.auth ?? OWNER,
    json: ((_res: unknown, status: number, value: unknown) => { answers.push([status, value]); }) as never, readBody: (async () => undefined) as never,
  });
  return { done, answers, forget };
}

describe("the rhythm routes", () => {
  it("answers GET with the view and the brief's next time", async () => {
    const one = call("GET", { morning: { at: 1, basis: "rhythm" } });
    await one.done;
    expect(one.answers).toEqual([[200, { ...VIEW, morning: { at: 1, basis: "rhythm" } }]]);
    const bare = call("GET");
    await bare.done;
    expect(bare.answers).toEqual([[200, VIEW]]);
  });
  it("forgets on DELETE", async () => {
    const one = call("DELETE");
    await one.done;
    expect(one.forget).toHaveBeenCalledOnce();
    expect(one.answers).toEqual([[200, { ok: true }]]);
  });
  it("answers 404 where nothing is recorded and 403 to a guest, without forgetting", async () => {
    const none = call("DELETE", { view: null });
    await none.done;
    expect(none.answers[0]![0]).toBe(404);
    expect(none.forget).not.toHaveBeenCalled();
    const guest = call("DELETE", { auth: GUEST });
    await guest.done;
    expect(guest.answers[0]![0]).toBe(403);
    expect(guest.forget).not.toHaveBeenCalled();
  });
  it("passes other methods on", async () => {
    await expect(call("POST").done).resolves.toBe(PASS);
  });
});
