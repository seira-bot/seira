import { SquareKanban } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useSharedDesktopMember } from "@/lib/shared-desktop-member";
import { ui } from "@/lib/ui-anchor";
import { useNeedsYou } from "@/state/needs-you";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";

import { SIMPLE_NAV_ROW } from "./SidebarSimpleNav";
import { needsYouTotal } from "./board/board-model";

/** The Board on the phone's home, under the Inbox row and in its shape, with the number of the Board's Needs you. */
export function SidebarPhoneBoardRow({ large, onOpened }: { large: boolean; onOpened: () => void }) {
  const dispatch = useStoreDispatch();
  const active = useStoreSelector((state) => state.activeView === "board");
  const member = useSharedDesktopMember();
  const count = needsYouTotal(useNeedsYou() ?? [], null);
  if (member) return null;
  const label = count > 0 ? t("board.row.count", { count }) : t("sidebar.nav.board");
  const number = count > 0 && (
    <span aria-hidden="true" data-board-count="" className="shrink-0 rounded-full bg-warning px-1.5 text-[11px] font-semibold tabular-nums text-panel">{count > 99 ? "99+" : count}</span>
  );
  return (
    <div className="px-3 pb-1">
      <button type="button" data-phone-board="" data-ui={ui("sidebar.board")} aria-label={label} aria-current={active || undefined}
        onClick={() => { dispatch({ type: "showBoard" }); onOpened(); }}
        className={large ? SIMPLE_NAV_ROW : "flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-raised/60 focus-visible:ring-2 focus-visible:ring-accent/60"}>
        {large ? <SquareKanban size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" /> : (
          <span className={cn("grid size-8 shrink-0 place-items-center rounded-full", active ? "bg-ink/[0.16] text-ink" : "bg-raised text-ink-secondary")}>
            <SquareKanban size={16} strokeWidth={1.75} aria-hidden="true" />
          </span>
        )}
        <span className={cn("min-w-0 flex-1 truncate", !large && "text-[15px] font-semibold leading-5 text-ink")}>{t("sidebar.nav.board")}</span>
        {number}
      </button>
    </div>
  );
}
