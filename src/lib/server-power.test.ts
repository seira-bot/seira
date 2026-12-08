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
import { restartServer, updateServer, type ServerPowerIo } from "./server-power";

type Answer = unknown | Error | ((n: number) => unknown);

function io(routes: Record<string, Answer[]>) {
  let clock = 0;
  const seen: Record<string, number> = {};
  const calls: string[] = [];
  return {
    calls,
    api: (async (path: string, init?: { method?: string }) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const list = routes[key] ?? [];
      const n = seen[key] = (seen[key] ?? -1) + 1;
      const answer = list[Math.min(n, list.length - 1)];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? (answer as (n: number) => unknown)(n) : answer;
    }) as unknown as ServerPowerIo["api"],
    sleep: async (ms: number) => { clock += ms; },
    now: () => clock,
    reload: vi.fn<() => void>(),
    remember: vi.fn<(marker: WakeMarker) => void>(),
    openUpdates: vi.fn<() => void>(),
  } satisfies ServerPowerIo & { calls: string[] };
}

const refusal = (status: number, body: Record<string, unknown>) => new ApiError("refused", status, body);
const GET = "GET /api/server/restart";
const POST = "POST /api/server/restart";

beforeEach(() => vi.clearAllMocks());

const up = (startedAt: unknown, wait?: string) => ({ offered: true, startedAt, ...(wait ? { wait } : {}) });

describe("restartServer", () => {
  it("reloads only after the server answers with a new start time, and keeps that time for the greeting", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting"), new Error("down"), up(2)], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
    expect(fake.remember).toHaveBeenCalledWith({ kind: "restart", place: "server", startedAt: 2, at: expect.any(Number) });
    expect(fake.remember.mock.invocationCallOrder[0]).toBeLessThan(fake.reload.mock.invocationCallOrder[0]!);
  });

  it("asks with interrupt only when the person accepted it", async () => {
    const bodies: unknown[] = [];
    for (const options of [undefined, { interrupt: true }]) {
      const fake = io({ [GET]: [up(1), up(2)], [POST]: [{ status: {} }] });
      const api = fake.api;
      fake.api = (async (path: string, init?: { method?: string; body?: string }) => {
        if (init?.method === "POST") bodies.push(JSON.parse(init.body ?? "null"));
        return api(path, init as never);
      }) as typeof fake.api;
      await restartServer(fake, options);
    }
    expect(bodies).toEqual([{}, { interrupt: true }]);
  });

  it("ignores an answer without a start time", async () => {
    const fake = io({ [GET]: [up(1), up(undefined), up("2"), up(3)], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ startedAt: 3 }));
  });

  it("keeps waiting when the restart request gets no answer and the server is restarting", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting"), up(5)], [POST]: [new TypeError("fetch failed")] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("fails without a greeting when the request never arrived or the restart stopped", async () => {
    for (const post of [new TypeError("fetch failed"), { status: {} }]) {
      const fake = io({ [GET]: [up(1), up(1)], [POST]: [post] });
      const failure = await restartServer(fake).catch((error) => error);
      expect(failure).toBeInstanceOf(PowerProblem);
      expect(failure.message).toContain("Couldn't restart");
      expect(fake.reload).not.toHaveBeenCalled();
      expect(fake.remember).not.toHaveBeenCalled();
    }
  });

  it("asks before it stops working bots", async () => {
    const fake = io({ [GET]: [up(1)], [POST]: [refusal(409, { code: "working", status: { activeTurns: 1 } })] });
    const failure = await restartServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain("still working");
    expect(failure.consent).toBe("Restart now");
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it.each([
    ["too-soon", "The server just started"],
    ["moving", "busy with an update"],
    ["updating", "busy with an update"],
    ["restarting", "busy with an update"],
    ["unknown", "Couldn't check whether the server is busy"],
    ["unavailable", "Couldn't restart"],
  ])("says what %s means", async (code, text) => {
    const fake = io({ [GET]: [up(1)], [POST]: [refusal(code === "too-soon" ? 429 : 409, { code })] });
    const failure = await restartServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain(text);
    expect(failure.consent).toBeUndefined();
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("fails when the first read gets no answer or no start time", async () => {
    for (const first of [new Error("down"), up(undefined)]) {
      const fake = io({ [GET]: [first] });
      await expect(restartServer(fake)).rejects.toBeInstanceOf(PowerProblem);
      expect(fake.calls).not.toContain(POST);
    }
  });

  it("gives up after two minutes", async () => {
    const fake = io({ [GET]: [up(1), up(1, "restarting")], [POST]: [{ status: {} }] });
    const failure = await restartServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain("not back yet");
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });
});

const UGET = "GET /api/updates/server";
const UPOST = "POST /api/updates/server";
const status = (outcome: string, extra: Record<string, unknown> = {}) => ({ mode: "button", current: "1.0.0", available: true, activeTurns: 0, run: { outcome, from: "1.0.0", at: 7 }, ...extra });
const idle = { mode: "button", current: "1.0.0", available: true, latest: "1.1.0", activeTurns: 0 };

describe("updateServer", () => {
  it("reloads after the update ends on a new version, and keeps that version for the greeting", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [idle, new Error("down"), status("running"), status("updated", { current: "1.1.0" })] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
    expect(fake.remember).toHaveBeenCalledWith({ kind: "update", place: "server", version: "1.1.0", at: expect.any(Number) });
  });

  it("waits while the run says updated but the old version still answers", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [idle, status("updated"), status("updated", { current: "1.1.0" })] });
    await updateServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ version: "1.1.0" }));
  });

  it("does not greet with an update when nothing changed", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [idle, status("unchanged")] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain("already up to date");
    expect(fake.reload).not.toHaveBeenCalled();
    expect(fake.remember).not.toHaveBeenCalled();
  });

  it("ignores answers without a run, and a run from before this request", async () => {
    const old = { ...status("updated", { current: "1.0.0" }), run: { outcome: "updated", from: "0.9.0", at: 3 } };
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [{ ...idle, run: old.run }, { ...idle }, old, status("updated", { current: "1.1.0" })] });
    await updateServer(fake);
    expect(fake.remember).toHaveBeenCalledWith(expect.objectContaining({ version: "1.1.0" }));
  });

  it("follows a run that started after an unanswered request", async () => {
    const fake = io({ [UPOST]: [new TypeError("fetch failed")], [UGET]: [idle, { ...idle }, status("running"), status("updated", { current: "1.1.0" })] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("says the request failed when an unanswered request starts no run", async () => {
    const fake = io({ [UPOST]: [new TypeError("fetch failed")], [UGET]: [{ ...idle, run: { outcome: "updated", from: "0.9.0", at: 3 } }] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("Couldn't ask the server to update");
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("asks before it stops working bots, and goes on with interrupt", async () => {
    const busy = { ...idle, activeTurns: 2 };
    const stopped = io({ [UGET]: [busy] });
    const failure = await updateServer(stopped).catch((error) => error);
    expect(failure.consent).toBe("Update now");
    expect(stopped.calls).not.toContain(UPOST);
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [busy, status("updated", { current: "1.1.0" })] });
    await updateServer(fake, { interrupt: true });
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("treats a run that is already running as accepted", async () => {
    const fake = io({ [UPOST]: [refusal(409, { status: status("running") })], [UGET]: [idle, status("updated", { current: "1.1.0" })] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("offers Details when the update is rolled back", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [idle, status("rolled-back")] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.actions.map((a: { label: string }) => a.label)).toEqual(["Details"]);
    failure.actions[0].run();
    expect(fake.openUpdates).toHaveBeenCalledTimes(1);
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("says updates were asked for too often", async () => {
    const fake = io({ [UGET]: [idle], [UPOST]: [refusal(429, { status: status("updated") })] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("too often");
  });

  it("says the request failed for any other refusal, or when the first read fails", async () => {
    const cases: Record<string, Answer[]>[] = [{ [UGET]: [idle], [UPOST]: [refusal(500, {})] }, { [UGET]: [new Error("down")] }];
    for (const routes of cases) {
      const failure = await updateServer(io(routes)).catch((error) => error);
      expect(failure.message).toContain("Couldn't ask the server to update");
    }
  });

  it("gives up after the deadline with Details", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [idle, status("running")] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("isn't back yet");
    expect(failure.actions).toHaveLength(1);
  });
});
