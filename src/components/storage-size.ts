import { intlLocale } from "@/lib/i18n";

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function storageSize(bytes: number): string {
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) { value /= 1024; unit++; }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: digits }).format(value)} ${UNITS[unit]}`;
}
