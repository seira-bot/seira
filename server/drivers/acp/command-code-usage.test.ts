import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

const data = vi.hoisted(() => ({ dir: "" }));
vi.mock("../../config.ts", async (original) => {
  const { mkdtempSync: make } = await import("node:fs");
  data.dir = make(join((await import("node:os")).tmpdir(), "seira-cc-usage-"));
  return { ...await original<typeof import("../../config.ts")>(), DATA_DIR: data.dir };
});

import { engineLimitFromUsage } from "../../limit-resets.ts";
import { fetchPlanUsage, planAccountsFromInstances, type PlanFetch, type PlanResponse } from "../../plan-usage.ts";
import { commandCodeKeySignIn, newCommandCodeAccountId } from "./command-code-accounts.ts";
import { commandCodePlanUsage, parseCommandCodeUsage } from "./command-code-usage.ts";

const home = mkdtempSync(join(tmpdir(), "seira-cc-home-"));
afterAll(() => { rmSync(home, { recursive: true, force: true }); rmSync(data.dir, { recursive: true, force: true }); });
beforeEach(() => { for (const name of ["COMMAND_CODE_API_KEY", "COMMANDCODE_API_ENV", "COMMANDCODE_API_URL", "COMMANDCODE_SANDBOX"]) vi.stubEnv(name, undefined); });

const RESET = Date.parse("2026-12-24T00:00:00.000Z");
const credits = (weekly: number) => ({
  credits: { planId: "individual-pro-v1", monthlyCredits: 12, purchasedCredits: 0, freeCredits: 0 },
  windowLimits: { limited: true, fiveHour: { used: 3, cap: 12, resetAt: RESET }, weekly: { used: weekly, cap: 40, resetAt: RESET } },
});
const answer = (status: number, body: unknown): PlanResponse => ({ ok: status < 400, status, text: async () => typeof body === "string" ? body : JSON.stringify(body) });
const server = (who: PlanResponse, usage: PlanResponse) => vi.fn<PlanFetch>(async (url) => url.includes("/whoami") ? who : usage);
const outside = (environment: Record<string, string>) => planAccountsFromInstances({ commandCode: { driver: "commandCodeAgent", environment: { HOME: home, USERPROFILE: home, ...environment } } });
const read = async (accounts: ReturnType<typeof outside>, fetch: PlanFetch) =>
  (await fetchPlanUsage(accounts, { fetch, credentials: { read: () => { throw new Error("not this reader"); } } })).providers;

it("reads each account's own windows with its own key", async () => {
  const added = newCommandCodeAccountId();
  const signIn = commandCodeKeySignIn(added, async () => {});
  await signIn.completeAuthentication(String((await signIn.startAuthentication()).flowId), "synthetic-added-key");
  const fetch = server(answer(200, { user: { userName: "a" } }), answer(200, credits(10)));
  vi.stubEnv("COMMAND_CODE_API_KEY", "synthetic-outside-key");
  vi.stubEnv("COMMANDCODE_API_URL", "https://elsewhere.example");
  const accounts = planAccountsFromInstances({ commandCode: { driver: "commandCodeAgent" }, [added]: { driver: "commandCodeAgent", displayName: "Work" } });
  const rows = await read(accounts, fetch);
  expect(rows, "the login that talks to another address is never sent to Command Code").toEqual([{
    id: added, name: "Work", driver: "commandCode", plan: "Pro", ok: true, error: null, extra: [], models: [],
    fiveHour: { available: true, usedPercent: 25, remainingPercent: 75, resetsAt: "2026-12-24T00:00:00.000Z" },
    weekly: { available: true, usedPercent: 25, remainingPercent: 75, resetsAt: "2026-12-24T00:00:00.000Z" },
  }]);
  expect(fetch.mock.calls.map(([url, init]) => [url, init.headers.Authorization, init.redirect])).toEqual([
    ["https://api.commandcode.ai/v1/whoami", "Bearer synthetic-added-key", "manual"],
    ["https://api.commandcode.ai/v1/billing/credits", "Bearer synthetic-added-key", "manual"],
  ]);
  expect(JSON.stringify(rows)).not.toContain("synthetic");
  await signIn.signOut();
  fetch.mockClear();
  expect(await read(accounts, fetch)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("asks for the organization the key belongs to", async () => {
  const fetch = server(answer(200, { org: { id: "org/1" } }), answer(200, credits(1)));
  await read(outside({ COMMAND_CODE_API_KEY: "synthetic-key" }), fetch);
  expect(fetch.mock.calls[1]![0]).toBe("https://api.commandcode.ai/v1/billing/credits?orgId=org%2F1");
});

it("has no row without a key, and says what went wrong with one", async () => {
  const fetch = server(answer(200, {}), answer(200, credits(1)));
  expect(await read(outside({}), fetch)).toEqual([]);
  expect(await commandCodePlanUsage(outside({ COMMAND_CODE_API_KEY: "synthetic-key", COMMANDCODE_SANDBOX: "true" })[0]!, { fetch })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  const error = async (who: PlanResponse, usage: PlanResponse) => (await read(outside({ COMMAND_CODE_API_KEY: "synthetic-key" }), server(who, usage)))[0]?.error;
  expect(await error(answer(401, {}), answer(200, credits(1)))).toBe("Sign in again in Command Code");
  expect(await error(answer(200, {}), answer(503, {}))).toBe("Could not reach Command Code");
  expect(await error(answer(200, {}), answer(200, "<html>"))).toBe("Command Code returned an unexpected usage response");
  expect(await error(answer(200, {}), answer(200, { other: 1 }))).toBe("Command Code returned an unexpected usage response");
  expect(await error(answer(302, ""), answer(200, credits(1)))).toBe("Command Code returned an unexpected usage response");
});

it("reports no window on a plan without limits, or with a broken one", () => {
  const none = { available: false, usedPercent: null, remainingPercent: null, resetsAt: null };
  expect(parseCommandCodeUsage({ ...credits(1), windowLimits: { ...credits(1).windowLimits, limited: false } })).toMatchObject({ plan: "Pro", fiveHour: none, weekly: none });
  expect(parseCommandCodeUsage({ windowLimits: { limited: true, fiveHour: { used: 1, cap: 0 }, weekly: { used: "1", cap: 4 } } })).toMatchObject({ plan: null, fiveHour: none, weekly: none });
  expect(parseCommandCodeUsage({ credits: { planId: "teams-pro" } })?.plan).toBe("Teams Pro");
});

it("shows a full window without holding the AI, because bought credits go on past it", async () => {
  const [row] = await read(outside({ COMMAND_CODE_API_KEY: "synthetic-key" }), server(answer(200, {}), answer(200, credits(60))));
  expect(engineLimitFromUsage(row!)).toMatchObject({ driver: "commandCode", window: "weekly", usedPercent: 100, resetsAt: RESET, blocked: false });
});
