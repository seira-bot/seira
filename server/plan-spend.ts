// The spend limit and the credits in a ChatGPT account's usage answer, and the shapes that carry amounts of any provider.
import type { PlanExtra } from "./plan-usage.ts";

/** Money in the provider's minor units: 4631 with exponent 2 is 46.31. */
export interface PlanSpend {
  usedMinor: number;
  limitMinor: number;
  currency: string;
  exponent: number;
}

/** A limit counted in the provider's own credits. */
export interface PlanCreditUse {
  used: number;
  limit: number;
}

/** Credits left on an account, or "unlimited". It has no limit to be a share of, so it is never a percent or a window. */
export type PlanCreditBalance = number | "unlimited";

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

const percentOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;

/** An amount as ChatGPT sends it: decimal text, such as "9.99". */
function decimalText(value: unknown): string | null {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  return /^\d{1,12}(\.\d{1,30})?$/.test(text) ? text : null;
}

/** Rounds on the digits: 1.005 as a float is under half a cent. */
function dollarsToCents(text: string): number {
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, "0")) + (fraction.charAt(2) >= "5" ? 1 : 0);
}

function resetTime(seconds: unknown): string | null {
  const date = new Date(typeof seconds === "number" ? seconds * 1000 : NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The person's own monthly limit in a ChatGPT workspace, as one line or none. The Codex CLI reads a `usd` amount as
 * dollars, and an absent unit as credits. A limit of "unlimited" is no limit, so it gives no line. */
export function codexSpendLimit(spendControl: unknown): PlanExtra[] {
  const limit = record(record(spendControl)?.individual_limit);
  if (!limit || limit.limit === "unlimited") return [];
  const unit = limit.unit ?? "credit";
  if (unit !== "usd" && unit !== "credit") return [];
  const left = percentOf(limit.remaining_percent);
  const usedPercent = percentOf(limit.used_percent) ?? (left === null ? null : 100 - left);
  if (usedPercent === null) return [];
  const line = { label: unit === "usd" ? "Monthly spend" : "Monthly credits", usedPercent, remainingPercent: 100 - usedPercent, resetsAt: resetTime(limit.reset_at) };
  const used = decimalText(limit.used), cap = decimalText(limit.limit);
  if (used === null || cap === null) return [line];
  return [unit === "usd"
    ? { ...line, spend: { usedMinor: dollarsToCents(used), limitMinor: dollarsToCents(cap), currency: "USD", exponent: 2 } }
    : { ...line, creditUse: { used: Number(used), limit: Number(cap) } }];
}

/** Empty for an account without credits. */
export function codexCredits(value: unknown): { creditBalance?: PlanCreditBalance } {
  const credits = record(value);
  if (credits?.unlimited === true) return { creditBalance: "unlimited" };
  const balance = credits?.has_credits === true ? decimalText(credits.balance) : null;
  return balance === null ? {} : { creditBalance: Number(balance) };
}
