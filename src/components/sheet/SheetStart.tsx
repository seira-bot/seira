import { FileUp, ListChecks, Table2, Wallet } from "lucide-react";
import { useRef, useState } from "react";

import type { SheetState } from "../../../shared/sheet";
import { t } from "@/lib/i18n";
import { openFileInSheet, type SheetFileProblem } from "@/state/sheets";
import { PageStart } from "../page/PageStart";
import { usePageAsk } from "../page/use-page-ask";
import { START_IDS, startOps, type StartId } from "./sheet-starts";
import type { SheetEditor } from "./use-sheet-editor";

const ICONS = { budget: Wallet, tracker: ListChecks, compare: Table2 } as const;
const PROBLEMS = {
  file_unreadable: "sheet.start.file.unreadable", file_too_big: "sheet.start.file.tooBig", file_old_or_locked: "sheet.start.file.oldOrLocked", sheet_not_empty: "sheet.start.file.notEmpty", failed: "sheet.start.file.failed",
} as const satisfies Record<SheetFileProblem, Parameters<typeof t>[0]>;

/** A new sheet before anything is in it: ask the bot for it, take a ready start, open a file, or go to the empty grid. */
export function SheetStart({ sheet, editor, onDone }: { sheet: SheetState; editor: SheetEditor; onDone: () => void }) {
  const ask = usePageAsk(sheet.threadId, sheet.title);
  const picker = useRef<HTMLInputElement>(null);
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<SheetFileProblem | null>(null);
  const open = async (file: File) => {
    setOpening(true);
    setProblem(null);
    const wrong = await openFileInSheet(sheet.id, file);
    setOpening(false);
    if (wrong) setProblem(wrong);
    else onDone();
  };
  return (
    <div data-sheet-start className="min-h-0 flex-1 overflow-y-auto">
      <PageStart title={t("sheet.start.title")} body={t("sheet.start.body")} placeholder={t("sheet.start.placeholder")} blankLabel={t("sheet.start.blank")}
        cards={START_IDS.map((id) => { const Icon = ICONS[id]; return { id, label: t(`sheet.start.${id}`), body: t(`sheet.start.${id}.body`), icon: <Icon size={18} /> }; })}
        onAsk={(text) => { ask(text); onDone(); }}
        onCard={(id) => { void editor.send(startOps(id as StartId, sheet.tabs[0]!.id), { base: sheet.seq, title: t(`sheet.start.${id as StartId}`) }); onDone(); }}
        onBlank={onDone}
        more={(
          <>
            <button type="button" disabled={opening} onClick={() => picker.current?.click()} className="ui-button ui-button-sm">
              <FileUp size={16} aria-hidden />{t(opening ? "sheet.start.opening" : "sheet.start.open")}
            </button>
            <input ref={picker} type="file" hidden accept=".xlsx,.csv,.tsv" aria-label={t("sheet.start.open")}
              onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void open(file); }} />
            {problem && <p role="alert" className="basis-full text-[13px] leading-[18px] text-danger">{t(PROBLEMS[problem])}</p>}
          </>
        )} />
    </div>
  );
}
