import type { SheetFill, SheetFormat, SheetStyle } from "../../../shared/sheet";
import type { t } from "@/lib/i18n";

type Key = Parameters<typeof t>[0];

/** The number formats a column can take, in menu order. */
export const FORMAT_CHOICES: ReadonlyArray<{ key: Key; format: SheetFormat | null }> = [
  { key: "sheet.format.automatic", format: null },
  { key: "sheet.format.text", format: { kind: "text" } },
  { key: "sheet.format.number", format: { kind: "number", decimals: 2 } },
  { key: "sheet.format.percent", format: { kind: "percent", decimals: 1 } },
  { key: "sheet.format.date", format: { kind: "date" } },
  { key: "sheet.format.idr", format: { kind: "currency", currency: "IDR", decimals: 0 } },
  { key: "sheet.format.usd", format: { kind: "currency", currency: "USD", decimals: 2 } },
  { key: "sheet.format.eur", format: { kind: "currency", currency: "EUR", decimals: 2 } },
];

export const sameFormat = (a: SheetFormat | undefined, b: SheetFormat | null): boolean => (b === null ? a === undefined : a?.kind === b.kind && a.currency === b.currency);

/** The format with one digit more or fewer after the point, or null when it can't change. */
export function withDecimals(format: SheetFormat | undefined, by: 1 | -1): SheetFormat | null {
  if (format && (format.kind === "text" || format.kind === "date")) return null;
  const digits = (format?.decimals ?? (format?.kind === "currency" && format.currency !== "IDR" ? 2 : 0)) + by;
  return digits < 0 || digits > 6 ? null : { ...(format ?? { kind: "number" }), decimals: digits };
}

export const FILL_KEYS: Record<SheetFill, Key> = {
  gray: "sheet.fill.gray", yellow: "sheet.fill.yellow", orange: "sheet.fill.orange", pink: "sheet.fill.pink",
  green: "sheet.fill.green", blue: "sheet.fill.blue", purple: "sheet.fill.purple",
};

const FILL_COLORS: Record<SheetFill, string> = {
  gray: "color-mix(in srgb, var(--color-ink) 9%, transparent)", yellow: "var(--wb-fill-yellow)", orange: "var(--wb-fill-peach)", pink: "var(--wb-fill-pink)",
  green: "var(--wb-fill-green)", blue: "var(--wb-fill-blue)", purple: "var(--wb-fill-purple)",
};
export const fillColor = (fill: SheetFill | undefined): string | undefined => (fill ? FILL_COLORS[fill] : undefined);

/** Text on a palette fill keeps one color in every theme, as the fill does. */
export const fillText = (fill: SheetFill | undefined): string | undefined => (fill && fill !== "gray" ? "var(--wb-on-fill, var(--color-ink))" : undefined);

export const alignClass = (align: SheetStyle["align"], right: boolean): string =>
  align === "center" ? "text-center" : align === "right" || (align === undefined && right) ? "text-right" : align === "left" ? "text-left" : "text-start";
