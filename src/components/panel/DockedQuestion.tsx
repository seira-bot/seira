import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

/** True inside a Needs-you card that sits above the message box on a phone, where the keyboard leaves little height. */
export const DockedCard = createContext(false);

/**
 * What a docked card asks. It stays in place while the answers under it scroll, two lines at first, then all of it in
 * a box of its own. Anywhere else the words draw as they are.
 */
export function DockedQuestion({ children }: { children: ReactNode }) {
  const docked = useContext(DockedCard);
  const text = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = text.current;
    if (!docked || open || !el) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [children, docked, open]);
  if (!docked) return <>{children}</>;
  return (
    <div data-needs-you-question="" className="sticky top-0 z-[1] flex items-start gap-2 bg-card pb-1">
      <div ref={text} tabIndex={open ? 0 : undefined}
        className={cn("min-w-0 flex-1 break-words leading-[22px]", open ? "max-h-[calc(var(--visible-height,100dvh)*0.22)] overflow-y-auto overscroll-contain" : "max-h-11 overflow-hidden")}>
        {children}
      </div>
      {(long || open) && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}
          className="-my-1 flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg px-1 text-[13px] font-medium text-ink-secondary focus-visible:outline-2 focus-visible:outline-focus">
          {t(open ? "question.showLess" : "ask.detail.more")}
        </button>
      )}
    </div>
  );
}
