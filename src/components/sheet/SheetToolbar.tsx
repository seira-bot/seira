import { AlignCenter, AlignLeft, AlignRight, ArrowDownAZ, ArrowUpDown, ArrowUpZA, Ban, Bold, ChevronDown, DecimalsArrowLeft, DecimalsArrowRight, PaintBucket, Pin, Redo2, Sigma, Undo2 } from "lucide-react";
import type { ReactNode } from "react";

import { SHEET_FILLS, type SheetFormat, type SheetStyle, type SheetStylePatch } from "../../../shared/sheet";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { InlineMenu, type InlineMenuItem } from "../document/InlineMenu";
import type { FunctionName } from "./formula-hint";
import { FILL_KEYS, fillColor, FORMAT_CHOICES, sameFormat, withDecimals } from "./sheet-look";

const Divider = () => <span aria-hidden className="mx-1 h-5 w-px shrink-0 bg-hairline/60" />;

function Tool({ label, pressed, disabled, onClick, children }: { label: string; pressed?: boolean; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      onClick={onClick} className={cn("ui-icon-button disabled:opacity-40", pressed && "bg-ink/[0.08] text-ink")}>
      {children}
    </button>
  );
}

const Swatch = ({ color }: { color: string }) => <span className="h-4 w-4 rounded-full border border-hairline" style={{ background: color }} />;
const ALIGN_ICONS = { left: AlignLeft, center: AlignCenter, right: AlignRight } as const;

export interface SheetToolbarProps {
  format: SheetFormat | undefined;
  style: SheetStyle | undefined;
  /** How the active cell lines up now, chosen or not. */
  align: "left" | "center" | "right";
  history: { undo(): void; redo(): void; canUndo: boolean; canRedo: boolean };
  /** Puts the rows of the table in the order of the active column; null when there is nothing to sort. */
  onSort: ((order: "asc" | "desc") => void) | null;
  /** What stays in view, and up to where the selection could keep it. */
  held: { rows: number; columns: number };
  onHold(held: { rows?: number; columns?: number }): void;
  /** Starts a formula with this function in the active cell. */
  onFunction(name: FunctionName): void;
  /** The Filter tool. */
  filter: ReactNode;
  onFormat(format: SheetFormat | null): void;
  /** One digit more or fewer in each selected column, which keeps its own format. */
  onDecimals(by: 1 | -1): void;
  onStyle(patch: SheetStylePatch): void;
}

/** The tools for the selected cells, always in view above the grid. A number format belongs to the whole column; bold, fill
 * and alignment to the cells. */
export function SheetToolbar({ format, style, align, history, onSort, held, onHold, onFunction, filter, onFormat, onDecimals, onStyle }: SheetToolbarProps) {
  const choice = FORMAT_CHOICES.find((one) => sameFormat(format, one.format));
  const label = choice ? t(choice.key) : format?.currency ?? t("sheet.column.format");
  const fewer = withDecimals(format, -1), more = withDecimals(format, 1);
  const formats: InlineMenuItem[] = FORMAT_CHOICES.map((one) => ({ key: one.key, label: t(one.key), checked: one === choice, onSelect: () => onFormat(one.format) }));
  const fills: InlineMenuItem[] = [
    { key: "none", label: t("sheet.fill.none"), icon: <Ban size={16} />, checked: !style?.fill, onSelect: () => onStyle({ fill: null }) },
    ...SHEET_FILLS.map((fill) => ({ key: fill, label: t(FILL_KEYS[fill]), icon: <Swatch color={fillColor(fill)!} />, checked: style?.fill === fill, onSelect: () => onStyle({ fill }) })),
  ];
  const aligns: InlineMenuItem[] = (["left", "center", "right"] as const).map((side) => {
    const Icon = ALIGN_ICONS[side];
    return { key: side, label: t(`sheet.align.${side}`), icon: <Icon size={16} />, checked: align === side, onSelect: () => onStyle({ align: side }) };
  });
  const sorts: InlineMenuItem[] = [
    { key: "asc", label: t("sheet.sort.asc"), icon: <ArrowDownAZ size={16} />, disabled: !onSort, onSelect: () => onSort?.("asc") },
    { key: "desc", label: t("sheet.sort.desc"), icon: <ArrowUpZA size={16} />, disabled: !onSort, onSelect: () => onSort?.("desc") },
  ];
  const holds: InlineMenuItem[] = [
    { key: "row", label: t("sheet.hold.firstRow"), checked: held.rows === 1, onSelect: () => onHold({ rows: held.rows === 1 ? 0 : 1 }) },
    { key: "column", label: t("sheet.hold.firstColumn"), checked: held.columns === 1, onSelect: () => onHold({ columns: held.columns === 1 ? 0 : 1 }) },
    { key: "none", label: t("sheet.hold.none"), disabled: !held.rows && !held.columns, separatorBefore: true, onSelect: () => onHold({ rows: 0, columns: 0 }) },
  ];
  const functions: InlineMenuItem[] = ([["SUM", "sheet.function.sum"], ["AVERAGE", "sheet.function.average"], ["COUNT", "sheet.function.count"], ["MIN", "sheet.function.min"], ["MAX", "sheet.function.max"]] as const)
    .map(([name, key]) => ({ key: name, label: t(key), onSelect: () => onFunction(name) }));
  const AlignIcon = ALIGN_ICONS[align];
  return (
    <div role="toolbar" aria-label={t("sheet.toolbar")} data-sheet-toolbar className="flex flex-wrap items-center gap-0.5 border-b border-hairline/40 px-2 py-1">
      <Tool label={t("sheet.undo")} disabled={!history.canUndo} onClick={history.undo}><Undo2 size={16} aria-hidden /></Tool>
      <Tool label={t("sheet.redo")} disabled={!history.canRedo} onClick={history.redo}><Redo2 size={16} aria-hidden /></Tool>
      <Divider />
      <InlineMenu items={formats} label={t("sheet.column.format")}
        trigger={<span className="ui-button ui-button-sm max-w-[180px]"><span className="truncate">{label}</span><ChevronDown size={14} aria-hidden /></span>} />
      <Tool label={t("sheet.decimals.fewer")} disabled={!fewer} onClick={() => onDecimals(-1)}><DecimalsArrowLeft size={16} aria-hidden /></Tool>
      <Tool label={t("sheet.decimals.more")} disabled={!more} onClick={() => onDecimals(1)}><DecimalsArrowRight size={16} aria-hidden /></Tool>
      <Divider />
      <Tool label={t("sheet.bold")} pressed={style?.bold === true} onClick={() => onStyle({ bold: style?.bold !== true })}><Bold size={16} aria-hidden /></Tool>
      <InlineMenu items={fills} label={t("sheet.fill")} trigger={<span className="ui-icon-button"><PaintBucket size={16} aria-hidden /></span>} />
      <InlineMenu items={aligns} label={t("sheet.align")} trigger={<span className="ui-icon-button"><AlignIcon size={16} aria-hidden /></span>} />
      <Divider />
      <InlineMenu items={sorts} label={t("sheet.sort")} trigger={<span className="ui-icon-button"><ArrowUpDown size={16} aria-hidden /></span>} />
      {filter}
      <InlineMenu items={holds} label={t("sheet.hold")} trigger={<span className={cn("ui-icon-button", (held.rows > 0 || held.columns > 0) && "bg-ink/[0.08] text-ink")}><Pin size={16} aria-hidden /></span>} />
      <Divider />
      <InlineMenu items={functions} label={t("sheet.function")} trigger={<span className="ui-icon-button"><Sigma size={16} aria-hidden /></span>} />
    </div>
  );
}
