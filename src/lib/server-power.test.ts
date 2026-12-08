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
import { PowerProblem } from "./power";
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
    openUpdates: vi.fn<() => void>(),
  } satisfies ServerPowerIo & { calls: string[] };
}

const refusal = (status: number, body: Record<string, unknown>) => new ApiError("refused", status, body);
const GET = "GET /api/server/restart";
const POST = "POST /api/server/restart";

beforeEach(() => vi.clearAllMocks());

describe("restartServer", () => {
  it("reloads when the server answers with a new start time", async () => {
    const fake = io({ [GET]: [{ offered: true, startedAt: 1 }, new Error("down"), { offered: true, startedAt: 1 }, { offered: true, startedAt: 2 }], [POST]: [{ status: {} }] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting when the restart request gets no answer", async () => {
    const fake = io({ [GET]: [{ offered: true, startedAt: 1 }, { offered: true, startedAt: 5 }], [POST]: [new TypeError("fetch failed")] });
    await restartServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["too-soon", "The server just started"],
    ["moving", "busy with an update"],
    ["updating", "busy with an update"],
    ["restarting", "busy with an update"],
    ["unavailable", "Couldn't restart"],
  ])("says what %s means", async (code, text) => {
    const fake = io({ [GET]: [{ offered: true, startedAt: 1 }], [POST]: [refusal(code === "too-soon" ? 429 : 409, { code })] });
    const failure = await restartServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain(text);
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("fails when the first read gets no answer", async () => {
    const fake = io({ [GET]: [new Error("down")] });
    await expect(restartServer(fake)).rejects.toBeInstanceOf(PowerProblem);
    expect(fake.calls).not.toContain(POST);
  });

  it("gives up after two minutes", async () => {
    const fake = io({ [GET]: [{ offered: true, startedAt: 1 }], [POST]: [{ status: {} }] });
    const failure = await restartServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.message).toContain("not back yet");
    expect(fake.reload).not.toHaveBeenCalled();
  });
});

const UGET = "GET /api/updates/server";
const UPOST = "POST /api/updates/server";
const status = (outcome: string) => ({ mode: "button", current: "1.0.0", available: true, activeTurns: 0, run: { outcome, from: "1.0.0", at: 1 } });

describe("updateServer", () => {
  it("reloads after the update ends", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [new Error("down"), status("running"), status("updated")] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("treats a run that is already running as accepted", async () => {
    const fake = io({ [UPOST]: [refusal(409, { status: status("running") })], [UGET]: [status("unchanged")] });
    await updateServer(fake);
    expect(fake.reload).toHaveBeenCalledTimes(1);
  });

  it("offers Details when the update is rolled back", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("rolled-back")] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure).toBeInstanceOf(PowerProblem);
    expect(failure.actions.map((a: { label: string }) => a.label)).toEqual(["Details"]);
    failure.actions[0].run();
    expect(fake.openUpdates).toHaveBeenCalledTimes(1);
    expect(fake.reload).not.toHaveBeenCalled();
  });

  it("says updates were asked for too often", async () => {
    const fake = io({ [UPOST]: [refusal(429, { status: status("updated") })] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("too often");
  });

  it("says the request failed for any other refusal", async () => {
    const fake = io({ [UPOST]: [refusal(500, {})] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("Couldn't ask the server to update");
  });

  it("gives up after the deadline with Details", async () => {
    const fake = io({ [UPOST]: [{ status: status("requested") }], [UGET]: [status("running")] });
    const failure = await updateServer(fake).catch((error) => error);
    expect(failure.message).toContain("isn't back yet");
    expect(failure.actions).toHaveLength(1);
  });
});
