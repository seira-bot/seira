import { useId, useLayoutEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import { t } from "@/lib/i18n";
import { useStartingWorkspace } from "@/lib/workspace-starting";

function Starting({ name }: { name: string }) {
  const ref = useRef<HTMLDialogElement>(null), title = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // Nothing the person does closes it: the page behind it has no server.
    dialog.setAttribute("closedby", "none");
    dialog.showModal();
    dialog.focus();
    // Close before unmount so the browser gives the focus back.
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} tabIndex={-1} aria-labelledby={title} data-workspace-starting onCancel={(event) => event.preventDefault()}
      // A click would take the caret from the message box, which then gets the focus back but no letters.
      onMouseDown={(event) => event.preventDefault()}
      className="ui-modal m-auto max-w-[min(420px,calc(100%-32px))] px-5 py-4 text-ink outline-none! backdrop:bg-black/50">
      <div className="flex items-center gap-3">
        <Loader2 size={18} aria-hidden="true" className="shrink-0 animate-spin text-ink-secondary motion-reduce:animate-none" />
        <p id={title} dir="auto" className="min-w-0 text-[14px] font-medium [overflow-wrap:anywhere]">{t("workspaceStarting.title", { name })}</p>
      </div>
    </dialog>
  );
}

/** Covers the old workspace from the click on another local one until its page loads: a native modal dialog, so it stands
 * over every other dialog and whatever opens later. */
export function WorkspaceStarting() {
  const starting = useStartingWorkspace();
  if (!starting) return null;
  const name = starting.name ?? t("rail.thisComputer");
  return <Starting key={name} name={name} />;
}
