import { Inbox } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closeInbox, openInbox, useInboxPanel, useInboxSupport } from "@/state/inbox";
import { useNeedsYouCount } from "./inbox/needs-you-count";

/** The Inbox in the window's top bar, with what needs the person as its number. `bar`: that bar's button look. */
export function FrameBarInbox({ bar }: { bar: string }) {
  const support = useInboxSupport();
  const count = useNeedsYouCount();
  const { open } = useInboxPanel();
  if (support === "no") return null;
  const label = count > 0 ? t("inbox.row.count", { count }) : t("inbox.panel.title");
  return (
    <button type="button" data-frame-inbox={count} aria-label={label} title={label} aria-pressed={open} onClick={() => (open ? closeInbox() : openInbox())}
      className={cn(bar, count > 0 && "w-auto gap-1 px-1", open && "bg-ink/[0.07] text-ink")}>
      <Inbox size={15} strokeWidth={1.75} aria-hidden="true" />
      {count > 0 && <span aria-hidden="true" data-frame-inbox-count="" className="rounded-full bg-warning px-1 text-[11px] font-semibold leading-[14px] tabular-nums text-panel">{count > 99 ? "99+" : count}</span>}
    </button>
  );
}
