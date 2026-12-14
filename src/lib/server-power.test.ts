// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/api", async () => {
  class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) {
      super(message);
    }
  }
  return { api: vi.fn(), ApiError };
});

import { ApiError } from "@/state/api";
import { PowerProblem, type WakeMarker } from "./power";
import { lifecycleRefusal, restartServer, updateServer, type ServerPowerIo } from "./server-power";

type Answer = unknown | Error | ((n: number) => unknown);

function io(routes: Record<string, Answer[]>) {
  let clock = 0;
  const seen: Record<string, number> = {};
  const calls: string[] = [];
  const posts: unknown[] = [];
  return {
    calls,
    posts,
    api: (async (path: string, init?: { method?: string; body?: string }) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (init?.method === "POST") posts.push(JSON.parse(init.body ?? "null"));
      const list = routes[key] ?? [];
      const n = seen[key] = (seen[key] ?? -1) + 1;
      const answer = list[Math.min(n, list.length - 1)];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? (answer as (n: number) => unknown)(n) : answer;
    }) as unknown as ServerPowerIo["api"],
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    id: () => "req-0001",
    reload: vi.fn<() => void>(),
    remember: vi.fn<(marker: WakeMarker) => void>(),
    openUpdates: vi.fn<() => void>(),
  } satisfies ServerPowerIo & { calls: string[]; posts: unknown[] };
}

const refusal = (status: number, body: Record<string, unknown>) => new ApiError("refused", status, body);
const GET = "GET /api/server/restart";
const POST = "POST /api/server/restart";
const ID = "req-0001";

beforeEach(() => vi.clearAllMocks());

const up = (startedAt: unknown, wait?: string, lastRequest?: { id: string; result: string }) => ({ offered: true, startedAt, ...(wait ? { wait } : {}), ...(lastRequest ? { lastRequest } : {}) });
const restarted = (startedAt: number) => up(startedAt, undefined, { id: ID, result: "restarted" });
const problem = async (work: Promise<unknown>) => {
  const failure = await work.catch((error) => error);
  expect(failure).toBeInstanceOf(PowerProblem);
  return failure as PowerProblem;
};

describe("restartServer", () => {
  it("reloads when the server reports this request as restarted with a new start time, and keeps that time for the greeting", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting"), new Error("down"), restarted(2)], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
    expect(fake.remember).toHaveBeenCalledWith({ kind: "restart", place: "server", startedAt: 2, at: expect.any(Number) });
    expect(fake.remember.mock.invocationCallOrder[0]).toBeLessThan(fake.reload.mock.invocationCallOrder[0]!);
  });

  it("sends its request id, and interrupt only when the person accepted it", async () => {
    const bodies: unknown[] = [];
    for (const options of [undefined, { interrupt: true }]) {
      const fake = io({ [GET]: [up(1), restarted(2)], [POST]: [{ status: {} }] });
      await restartServer(fake, options);
      bodies.push(...fake.posts);
    }
    expect(bodies).toEqual([{ id: ID }, { id: ID, interrupt: true }]);
  });

  it("does not reload on a new start time that no outcome of this request confirms", async () => {
    for (const answer of [up(2), up(2, undefined, { id: "other-request", result: "restarted" })]) {
      const fake = io({ [GET]: [up(1), answer], [POST]: [{ status: {} }] });
      const failure = await problem(restartServer(fake));
      expect(failure.message).toContain("couldn't confirm");
      expect(fake.reload).not.toHaveBeenCalled();
      expect(fake.remember).not.toHaveBeenCalled();
    }
  });

  it("fails when the server reports this request as failed", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting"), up(1, undefined, { id: ID, result: "failed" })], [POST]: [{ status: {} }] });
    const failure = await problem(restartServer(fake));
    expect(failure.message).toContain("Couldn't restart");
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });

  it("ignores the outcome of another request", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting", { id: "other-request", result: "failed" }), restarted(3)], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ startedAt: 3 }));
  });

  it("ignores an answer without a start time", async () => {
    const fake = io({ [GET]: [up(1), up(undefined), up("2"), restarted(3)], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ startedAt: 3 }));
  });

  it("goes on to follow the restart when the request gets no answer", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting"), restarted(5)], [POST]: [new TypeError("fetch failed")] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("fails without a greeting when the request never arrived or the restart stopped", async () => {
    for (const post of [new TypeError("fetch failed"), { status: {} }]) {
      const fake = io({ [GET]: [up(1), up(1)], [POST]: [post] });
      const failure = await problem(restartServer(fake));
      expect(failure.message).toContain("Couldn't restart");
      expect(fake.reload).not.toHaveBeenCalled();
      expect(fake.remember).not.toHaveBeenCalled();
    }
  });

  it("asks before it stops working bots, with the consent label", async () => {
    const fake = io({ [GET]: [up(1)], [POST]: [refusal(409, { code: "working", status: { activeTurns: 1 } })] });
    const failure = await problem(restartServer(fake));
    expect(failure.message).toContain("still working");
    expect(failure.consent).toBe("Restart now");
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["too-soon", "The server just started"],
    ["moving", "busy with an update"],
    ["updating", "busy with an update"],
    ["restarting", "busy with an update"],
    ["running", "busy with an update"],
    ["unknown", "Couldn't check whether the server is busy"],
    ["unavailable", "Couldn't restart"],
  ])("says what %s means", async (code, text) => {
    const fake = io({ [GET]: [up(1)], [POST]: [refusal(code === "too-soon" ? 429 : 409, { code })] });
    const failure = await problem(restartServer(fake));
    expect(failure.message).toContain(text);
    expect(failure.consent).toBeUndefined();
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("fails when the first read gets no answer or no start time", async () => {
    for (const first of [new Error("down"), up(undefined)]) {
      const fake = io({ [GET]: [first] });
      await problem(restartServer(fake));
      expect(fake.calls).not.toContain(POST);
    }
  });

  it("gives up after two minutes", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting")], [POST]: [{ status: {} }] });
    const failure = await problem(restartServer(fake));
    expect(failure.message).toContain("not back yet");
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });
});

describe("lifecycleRefusal", () => {
  it("names a hold, and nothing for another code", () => {
    for (const code of ["moving", "updating", "restarting", "running"]) expect(lifecycleRefusal(code)).toContain("busy");
    expect(lifecycleRefusal("unknown")).toContain("Couldn't check");
    expect(lifecycleRefusal("uncertain")).toContain("can't tell");
    expect(lifecycleRefusal("working")).toBeNull();
    expect(lifecycleRefusal(undefined)).toBeNull();
  });
});

const UGET = "GET /api/updates/server";
const UPOST = "POST /api/updates/server";
const status = (outcome: string, extra: Record<string, unknown> = {}, runId: string | undefined = ID) => ({
  mode: "button", current: "1.0.0", available: true, activeTurns: 0, run: { outcome, from: "1.0.0", at: 7, ...(runId ? { id: runId } : {}) }, ...extra,
});
const finished = status("updated", { current: "1.1.0" });

describe("updateServer", () => {
  it("asks first, with no read before, and sends its request id", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [finished] });
    await updateServer(fake);
    expect(fake.calls[0]).toBe(UPOST);
    expect(fake.posts).toEqual([{ id: ID }]);
  });

  it("reloads after the update ends on a new version, and keeps that version for the greeting", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [new Error("down"), status("running"), finished] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
    expect(fake.remember).toHaveBeenCalledWith({ kind: "update", place: "server", version: "1.1.0", at: expect.any(Number) });
  });

  it("waits while the run says updated but the old version still answers", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("updated"), finished] });
    await updateServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ version: "1.1.0" }));
  });

  it("does not greet, and says it can't tell, when the run of this request turns uncertain", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("running"), status("uncertain", { current: "1.1.0" })] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain("can't tell");
    expect(failure.actions).toHaveLength(1);
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });

  it("does not greet with an update when nothing changed", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("unchanged")] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain("already up to date");
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });

  it("says it can't confirm when only other requests' runs answer after an accepted request", async () => {
    const other = status("updated", { current: "1.1.0" }, "other-request");
    for (const answer of [other, { ...status("updated"), run: { outcome: "updated", from: "1.0.0", at: 7 } }, { mode: "button", current: "1.0.0", available: true, activeTurns: 0 }]) {
      const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [answer] });
      const failure = await problem(updateServer(fake));
      expect(failure.message).toContain("couldn't confirm");
      expect(failure.actions).toHaveLength(1);
      expect(fake.reload).not.toHaveBeenCalled();
      expect(fake.remember).not.toHaveBeenCalled();
    }
  });

  it("tolerates two answers of another request, then follows its own", async () => {
    const other = status("running", {}, "other-request");
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [other, other, status("running"), finished] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("follows its own run after a request that got no answer", async () => {
    const fake = io({ [UPOST]: [new TypeError("fetch failed")], [UGET]: [status("running"), finished] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("says the request failed when an unanswered request starts no run of its own", async () => {
    const fake = io({ [UPOST]: [new TypeError("fetch failed")], [UGET]: [status("updated", {}, "other-request")] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain("Couldn't ask the server to update");
    expect(failure.actions).toHaveLength(1);
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("asks before it stops working bots, and goes on with interrupt", async () => {
    const stopped = io({ [UPOST]: [refusal(409, { code: "working", status: { activeTurns: 2 } })] });
    const failure = await problem(updateServer(stopped));
    expect(failure.message).toContain("still working");
    expect(failure.consent).toBe("Update now");
    expect(stopped.calls).toEqual([UPOST]);
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [finished] });
    await updateServer(fake, { interrupt: true });
    expect(fake.posts).toEqual([{ id: ID, interrupt: true }]);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["running", "busy with an update"],
    ["moving", "busy with an update"],
    ["updating", "busy with an update"],
    ["restarting", "busy with an update"],
    ["unknown", "Couldn't check whether the server is busy"],
    ["up-to-date", "Couldn't ask the server to update"],
  ])("says what a %s refusal means", async (code, text) => {
    const fake = io({ [UPOST]: [refusal(409, { code })] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain(text);
    expect(failure.consent).toBeUndefined();
    expect(fake.calls).toEqual([UPOST]);
  });

  it("opens Settings for backup review without requesting deletion from Power", async () => {
    const backup = { createdAt: Date.UTC(2026, 9, 9), sizeMiB: 660, token: "d".repeat(32) };
    const denied = status("not-changed", { layout: "docker" });
    const run = { ...denied.run, reason: "no-room", space: { neededMiB: 1300, freeMiB: 740, backup } };
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [{ ...denied, run }] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain("740 MiB available");
    expect(failure.actions.map((action) => action.label)).toEqual(["Review backup"]);
    failure.actions[0]!.run();
    expect(fake.openUpdates).toHaveBeenCalledTimes(1);
    expect(fake.posts).toEqual([{ id: ID }]);
  });

  it("offers Details when the update is rolled back", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("rolled-back")] });
    const failure = await problem(updateServer(fake));
    expect(failure.actions.map((a) => a.label)).toEqual(["Details"]);
    failure.actions[0]!.run();
    expect(fake.openUpdates).toHaveBeenCalledTimes(1);
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("says updates were asked for too often", async () => {
    const failure = await problem(updateServer(io({ [UPOST]: [refusal(429, { code: "too-soon" })] })));
    expect(failure.message).toContain("too often");
  });

  it("says the request failed for any other refusal", async () => {
    const failure = await problem(updateServer(io({ [UPOST]: [refusal(500, {})] })));
    expect(failure.message).toContain("Couldn't ask the server to update");
  });

  it("gives up after the deadline with Details", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("running")] });
    const failure = await problem(updateServer(fake));
    expect(failure.message).toContain("isn't back yet");
    expect(failure.actions).toHaveLength(1);
  });
});
