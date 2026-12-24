import { ChartNoAxesGantt, Lightbulb, Workflow } from "lucide-react";
import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import { PageStart } from "../page/PageStart";
import { usePageAsk } from "../page/use-page-ask";
import type { WhiteboardEditor } from "./use-whiteboard-undo";
import { forgetCamera } from "./whiteboard-camera";
import { templateElements, type WhiteboardTemplate } from "./whiteboard-templates";

const ICONS = { flow: Workflow, ideas: Lightbulb, plan: ChartNoAxesGantt };
const TEMPLATES = Object.keys(ICONS) as WhiteboardTemplate[];

/** Whether a page shows the start screen: it was empty when it opened, and nobody started yet. The first item closes it
 * for good, so clearing a page does not bring it back. */
export function useWhiteboardStart(page: string | null, empty: boolean): [open: boolean, close: () => void] {
  const [start, setStart] = useState<{ page: string | null; open: boolean }>({ page: null, open: false });
  const now = start.page === page ? { page, open: start.open && empty } : { page, open: page !== null && empty };
  if (now.page !== start.page || now.open !== start.open) setStart(now);
  return [now.open, () => setStart({ page, open: false })];
}

/** The first screen of an empty page: ask the bot, take a template or start alone. */
export function WhiteboardStart({ threadId, cameraKey, title, bot, editor, onClose }: {
  threadId: string;
  cameraKey: string;
  title: string;
  bot: string;
  editor: WhiteboardEditor;
  onClose: () => void;
}) {
  const ask = usePageAsk(threadId, title);
  useEffect(() => forgetCamera(cameraKey), [cameraKey]);
  return (
    <div data-wb-start className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-app">
      <div className="my-auto w-full">
        <PageStart
          title={t("whiteboard.start.title")} body={t("whiteboard.start.body", { bot })} placeholder={t("whiteboard.start.placeholder")} blankLabel={t("whiteboard.start.blank")}
          cards={TEMPLATES.map((id) => { const Icon = ICONS[id]; return { id, label: t(`whiteboard.template.${id}`), body: t(`whiteboard.template.${id}.about`), icon: <Icon size={16} aria-hidden /> }; })}
          onAsk={(text) => { ask(t("whiteboard.start.ask", { text })); onClose(); }}
          onCard={(id) => { editor.add(templateElements(id as WhiteboardTemplate)); }}
          onBlank={onClose} />
      </div>
    </div>
  );
}
