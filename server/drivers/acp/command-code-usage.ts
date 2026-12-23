// The 5-hour and weekly limits of a Command Code account, for the plan-usage report. The two requests, their order and
// the answer's shape are those of the CLI's own /usage (command-code 1.100).
// Security: the account's key goes only into the request header, and only to Command Code's production address.
import type { PlanAccount, PlanFetch, PlanWindow, PlanWindows } from "../../plan-usage.ts";
import { addedAccountEnvironment, API_TARGET_ENV, commandCodeCredential, isAddedCommandCodeAccount } from "./command-code-accounts.ts";

const API = "https://api.commandcode.ai";
/** Both requests together may take as long as any other engine's usage. */
const READ_DEADLINE_MS = 8_000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const NONE: PlanWindow = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };

function limitWindow(value: unknown): PlanWindow {
  const row = record(value), used = row?.used, cap = row?.cap, resetAt = row?.resetAt;
  if (typeof used !== "number" || typeof cap !== "number" || !Number.isFinite(used) || !(cap > 0) || !Number.isFinite(cap)) return NONE;
  const usedPercent = Math.min(100, Math.max(0, (used / cap) * 100));
  const reset = typeof resetAt === "number" || typeof resetAt === "string" ? new Date(resetAt) : null;
  return { available: true, usedPercent, remainingPercent: 100 - usedPercent,
    resetsAt: reset && !Number.isNaN(reset.getTime()) && reset.getTime() > 0 ? reset.toISOString() : null };
}

/** "individual-pro-v1" is "Pro", "teams-pro" is "Teams Pro". */
function planName(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,60}$/i.test(value)) return null;
  const words = value.toLowerCase().replace(/_/g, "-").replace(/^individual-/, "").replace(/-v\d+$/, "").split("-").filter(Boolean);
  return words.map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ") || null;
}

export function parseCommandCodeUsage(body: unknown): PlanWindows | null {
  const root = record(body), credits = record(root?.credits), limits = record(root?.windowLimits);
  if (!credits && !limits) return null;
  const shown = limits?.limited === true;
  return { plan: planName(credits?.planId), fiveHour: shown ? limitWindow(limits.fiveHour) : NONE, weekly: shown ? limitWindow(limits.weekly) : NONE, extra: [], models: [] };
}

export type CommandCodeUsageProblem = "refused" | "unreachable" | "unexpected";

/** Null when the account is signed out, or its CLI talks to an address other than Command Code's own. */
export async function commandCodePlanUsage(account: PlanAccount, deps: { fetch: PlanFetch; timeoutMs?: number }, base: NodeJS.ProcessEnv = process.env): Promise<PlanWindows | CommandCodeUsageProblem | null> {
  const env = { ...base, ...account.environment };
  if (isAddedCommandCodeAccount(account.id)) addedAccountEnvironment(env, account.id);
  if (API_TARGET_ENV.some((name) => env[name]?.trim())) return null;
  const key = commandCodeCredential(env, account.id)?.key;
  if (!key) return null;
  const signal = AbortSignal.timeout(deps.timeoutMs ?? READ_DEADLINE_MS);
  const read = async (path: string): Promise<{ body: unknown } | CommandCodeUsageProblem> => {
    try {
      const response = await deps.fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal, redirect: "manual" });
      if (response.status === 401 || response.status === 403) return "refused";
      if (!response.ok) return response.status >= 500 ? "unreachable" : "unexpected";
      const text = await response.text();
      try { return { body: JSON.parse(text) as unknown }; } catch { return "unexpected"; }
    } catch { return "unreachable"; }
  };
  const who = await read("/v1/whoami");
  if (typeof who === "string") return who;
  const org = record(record(who.body)?.org)?.id;
  const answer = await read(`/v1/billing/credits${typeof org === "string" && org ? `?orgId=${encodeURIComponent(org)}` : ""}`);
  if (typeof answer === "string") return answer;
  return parseCommandCodeUsage(answer.body) ?? "unexpected";
}
