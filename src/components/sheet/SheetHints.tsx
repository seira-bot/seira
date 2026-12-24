import { CircleAlert } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

import { FormulaError } from "../../../shared/sheet-formula";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { FormulaHint, FunctionName } from "./formula-hint";

const Card = ({ style, children, ...rest }: { style: CSSProperties; children: ReactNode; "data-formula-hint"?: boolean; "data-cell-error"?: string }) => (
  // Keeps the caret in the cell while someone clicks in the card.
  <div {...rest} style={style} onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
    className="absolute z-[8] flex w-72 flex-col gap-1 rounded-xl border border-hairline/60 bg-panel p-3 text-[13px] leading-[18px] text-ink shadow-lg">{children}</div>
);

const argsOf = (name: FunctionName): string[] => (name === "TODAY" ? [] : t(`sheet.fn.${name}.args`).split(", "));

/** Beside a formula being typed: the functions that match the word so far, or what the function at the caret needs, and
 * what the formula gives now. */
export function FormulaHintCard({ hint, choice, now, style, onPick }: { hint: FormulaHint; choice: number; now: string | null; style: CSSProperties; onPick: (name: FunctionName) => void }) {
  if (hint.names.length) {
    return (
      <Card data-formula-hint style={style}>
        <div role="listbox" aria-label={t("sheet.function.list")} className="-m-1.5 flex flex-col">
          {hint.names.map((name, i) => (
            <button key={name} type="button" role="option" aria-selected={i === choice} tabIndex={-1} onClick={() => onPick(name)}
              className={cn("flex flex-col rounded-lg px-2 py-1 text-start hover:bg-ink/[0.06]", i === choice && "bg-ink/[0.06]")}>
              <span className="font-mono text-[12px] font-semibold">{name}</span>
              <span className="text-ink-secondary">{t(`sheet.fn.${name}`)}</span>
            </button>
          ))}
        </div>
      </Card>
    );
  }
  if (!hint.call && now === null) return null;
  const args = hint.call ? argsOf(hint.call.name) : [];
  return (
    <Card data-formula-hint style={style}>
      {hint.call && (
        <>
          <div className="font-mono text-[12px]"><span className="font-semibold">{hint.call.name}</span>({args.map((arg, i) => (
            <span key={arg}>{i > 0 && ", "}<span className={cn(i === Math.min(hint.call!.arg, args.length - 1) ? "font-semibold text-accent" : "text-ink-secondary")}>{arg}</span></span>
          ))})</div>
          <div className="text-ink-secondary">{t(`sheet.fn.${hint.call.name}`)}</div>
        </>
      )}
      {now !== null && <div role="status" className="flex gap-2"><span className="text-ink-secondary">{t("sheet.function.now")}</span><span className="min-w-0 truncate font-semibold tabular-nums">{now}</span></div>}
    </Card>
  );
}

const REASONS = { "#DIV/0!": "div", "#VALUE!": "value", "#REF!": "ref", "#NAME?": "name", "#N/A": "na", "#NUM!": "num", "#ERROR!": "syntax" } as const;

/** Beside a cell with an error: what went wrong in plain words, and the ways out of it. */
export function CellErrorCard({ error, lost, source, style, onUndo, onEdit, onGoTo, onAsk }: {
  error: FormulaError; style: CSSProperties;
  /** The formula used cells that were deleted. */
  lost: boolean;
  /** The cell the error comes from, when it is another one. */
  source: string | null;
  onUndo?: () => void; onEdit?: () => void; onGoTo: (cell: string) => void; onAsk?: () => void;
}) {
  const reason = lost ? "lost" : REASONS[error.code];
  return (
    <Card data-cell-error={error.code} style={style}>
      <div className="flex items-center gap-2 font-semibold"><CircleAlert size={16} aria-hidden className="shrink-0 text-danger" />{t(`sheet.error.${reason}.title`)}</div>
      <div className="text-ink-secondary">{source ? t("sheet.error.from", { cell: source }) : t(`sheet.error.${reason}.body`)}</div>
      <div className="mt-1 flex flex-wrap gap-2 empty:hidden">
        {source && <button type="button" className="ui-button ui-button-sm" onClick={() => onGoTo(source)}>{t("sheet.error.goTo", { cell: source })}</button>}
        {!source && onUndo && <button type="button" className="ui-button ui-button-sm" onClick={onUndo}>{t("sheet.error.undoDelete")}</button>}
        {!source && onEdit && <button type="button" className="ui-button ui-button-sm" onClick={onEdit}>{t("sheet.error.edit")}</button>}
        {onAsk && <button type="button" className="ui-button ui-button-sm" onClick={onAsk}>{t("sheet.error.ask")}</button>}
      </div>
    </Card>
  );
}
