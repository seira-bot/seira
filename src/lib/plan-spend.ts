import { activeLocale, t } from "./i18n";

export interface PlanSpend {
  usedMinor: number;
  limitMinor: number;
  currency: string;
  exponent: number;
}

function money(minor: number, currency: string, exponent: number): string {
  const amount = minor / 10 ** exponent;
  try {
    return new Intl.NumberFormat(activeLocale(), { style: "currency", currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent }).format(amount);
  } catch {
    return `${amount.toFixed(Math.min(exponent, 100))} ${currency}`;
  }
}

export interface PlanCreditUse {
  used: number;
  limit: number;
}

const credits = (amount: number): string => new Intl.NumberFormat(activeLocale(), { maximumFractionDigits: 2 }).format(amount);

/** "120 of 500 credits used". */
export function formatPlanCredits(use: PlanCreditUse): string {
  return t("planUsage.creditAmounts", { used: credits(use.used), limit: credits(use.limit) });
}

/** "1,250.5 left", or "Unlimited". */
export function formatCreditBalance(balance: number | "unlimited"): string {
  return balance === "unlimited" ? t("planUsage.creditsUnlimited") : t("planUsage.creditsLeft", { amount: credits(balance) });
}

/** "$46.31 of $500.00 spent". */
export function formatPlanSpend(spend: PlanSpend): string {
  return t("planUsage.spendAmounts", { used: money(spend.usedMinor, spend.currency, spend.exponent), limit: money(spend.limitMinor, spend.currency, spend.exponent) });
}
