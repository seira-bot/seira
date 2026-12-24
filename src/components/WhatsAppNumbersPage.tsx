import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Loader2, MoreHorizontal, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import type { WhatsAppChatsControls } from "@/lib/whatsapp-chats";
import type { WhatsAppNumbersControls, WhatsAppNumbersProblem } from "@/lib/whatsapp-numbers";
import { WhatsAppActivityTab } from "./WhatsAppActivityTab";
import { WhatsAppChatsTab } from "./WhatsAppChats";
import {
  whatsappStatusLine,
  type WhatsAppGroupsMode,
  type WhatsAppHolder,
  type WhatsAppNumberView,
  type WhatsAppStatusTone,
} from "../../shared/whatsapp-numbers";

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), [href]";

const pill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const primaryPill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const iconButton = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

const TONE_DOT: Record<WhatsAppStatusTone, string> = {
  ok: "bg-success",
  busy: "bg-ink-tertiary",
  warn: "bg-warning",
  off: "bg-danger",
};

const clockTime = (epochMs: number) => new Date(epochMs).toLocaleTimeString(activeLocale(), { hour: "2-digit", minute: "2-digit" });

function StatusLine({ number }: { number: WhatsAppNumberView }) {
  const line = whatsappStatusLine(number.status, clockTime);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[line.tone])} />
      <span>{t(`apps.whatsapp.numbers.status.${line.key}` as const, line.params)}</span>
    </span>
  );
}

function Initial({ name, department }: { name: string; department?: boolean }) {
  return (
    <span aria-hidden="true" className={cn("flex size-9 shrink-0 items-center justify-center bg-raised text-[14px] font-semibold text-ink-secondary", department ? "rounded-lg" : "rounded-full")}>
      {[...name.trim()][0]?.toUpperCase() ?? ""}
    </span>
  );
}

const GROUPS_KEY: Record<WhatsAppGroupsMode, "apps.whatsapp.numbers.groups.mentioned" | "apps.whatsapp.numbers.groups.never" | "apps.whatsapp.numbers.groups.always"> = {
  mentioned: "apps.whatsapp.numbers.groups.mentioned",
  never: "apps.whatsapp.numbers.groups.never",
  always: "apps.whatsapp.numbers.groups.always",
};

function holderLine(holder: WhatsAppHolder): string {
  const parts = [
    t(`apps.whatsapp.numbers.role.${holder.role}` as const),
    holder.scope === "chosen" ? t("apps.whatsapp.numbers.scope.chosen", { count: holder.chosenCount ?? 0 }) : t(`apps.whatsapp.numbers.scope.${holder.scope}` as const),
  ];
  if (holder.pick) parts.push(t(holder.pick === "free" ? "apps.whatsapp.numbers.pick.free" : "apps.whatsapp.numbers.pick.turns"));
  return parts.join(" · ");
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 text-[13px] leading-5">
      <dt className="text-ink">{label}</dt>
      <dd className="min-w-0 truncate text-end text-ink-secondary tabular-nums">{value}</dd>
    </div>
  );
}

/** The phone number, unless it is the name already, and the status. */
function PhoneAndStatus({ number }: { number: WhatsAppNumberView }) {
  return (
    <>
      {number.phone !== "" && number.phone !== number.name && (
        <>
          <span className="shrink-0 tabular-nums">{number.phone}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <StatusLine number={number} />
    </>
  );
}

export type WhatsAppPageControls = WhatsAppNumbersControls & WhatsAppChatsControls;

type DetailTab = "chats" | "holders" | "activity";
const DETAIL_TABS: readonly DetailTab[] = ["chats", "holders", "activity"];
const TAB_LABEL = {
  chats: "apps.whatsapp.numbers.tab.chats",
  holders: "apps.whatsapp.numbers.holders",
  activity: "apps.whatsapp.numbers.tab.activity",
} as const satisfies Record<DetailTab, string>;

function NumberDetail({ number, controls, onRename, onRemove, onLinkAgain, onBack }: {
  number: WhatsAppNumberView;
  controls: WhatsAppChatsControls & Pick<WhatsAppNumbersControls, "botName">;
  onRename: (typed: string) => void;
  onRemove: () => void;
  onLinkAgain: () => void;
  onBack: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [typed, setTyped] = useState(number.name);
  const [tab, setTab] = useState<DetailTab>("chats");
  const tabRefs = useRef<Record<DetailTab, HTMLButtonElement | null>>({ chats: null, holders: null, activity: null });
  const menuRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    backRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!menu) return undefined;
    const onPointer = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMenu(false);
    };
    document.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  const signedOut = number.status.state === "signed_out";
  const finishRename = () => {
    onRename(typed);
    setRenaming(false);
  };

  return (
    <div data-whatsapp-number={number.id} className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="flex items-center gap-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("apps.whatsapp.numbers.back")} className={iconButton}>
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form
              data-escape-first=""
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                finishRename();
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                setRenaming(false);
              }}
            >
              <input
                autoFocus
                value={typed}
                maxLength={60}
                aria-label={t("apps.whatsapp.numbers.renameLabel")}
                onChange={(event) => setTyped(event.target.value)}
                className="h-8 min-w-0 flex-1 rounded-lg bg-raised px-3 text-[14px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              />
              <button type="submit" className={primaryPill}>{t("common.save")}</button>
              <button type="button" onClick={() => setRenaming(false)} className={pill}>{t("common.cancel")}</button>
            </form>
          ) : (
            <>
              <h3 className="truncate text-[15px] font-semibold leading-6 text-ink">{number.name}</h3>
              <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[13px] leading-5 text-ink-secondary">
                <PhoneAndStatus number={number} />
              </p>
            </>
          )}
        </div>
        {!renaming && (
          <div ref={menuRef} className="relative">
            <button type="button" aria-haspopup="menu" aria-expanded={menu} aria-label={t("apps.whatsapp.numbers.menu")} onClick={() => setMenu((open) => !open)} className={iconButton}>
              <MoreHorizontal size={18} aria-hidden="true" />
            </button>
            {menu && (
              <div role="menu" data-escape-first="" className="absolute end-0 top-9 z-10 flex min-w-[180px] flex-col rounded-xl border border-hairline/50 bg-panel p-1 shadow-xl">
                {[
                  { label: t("apps.whatsapp.numbers.rename"), run: () => { setTyped(number.name); setRenaming(true); } },
                  ...(signedOut ? [{ label: t("apps.whatsapp.numbers.linkAgain"), run: onLinkAgain }] : []),
                  { label: t("apps.whatsapp.numbers.remove"), run: onRemove },
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      item.run();
                    }}
                    className="rounded-lg px-3 py-2 text-start text-[13px] leading-5 text-ink hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {signedOut && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-xl bg-raised px-3 py-2">
          <p className="min-w-0 flex-1 basis-48 text-[13px] leading-5 text-ink">{t("apps.whatsapp.numbers.signedOutNote")}</p>
          <button type="button" onClick={onLinkAgain} className={pill}>{t("apps.whatsapp.numbers.linkAgain")}</button>
        </div>
      )}

      <div role="tablist" aria-label={t("apps.whatsapp.numbers.tabs")} className="flex gap-1 border-b border-hairline/40">
        {DETAIL_TABS.map((item) => (
          <button
            key={item}
            ref={(node) => {
              tabRefs.current[item] = node;
            }}
            type="button"
            role="tab"
            id={`whatsapp-tab-${item}`}
            aria-selected={tab === item}
            aria-controls="whatsapp-tab-panel"
            tabIndex={tab === item ? 0 : -1}
            onClick={() => setTab(item)}
            onKeyDown={(event) => {
              const at = DETAIL_TABS.indexOf(item);
              const last = DETAIL_TABS.length - 1;
              const target = event.key === "ArrowRight" ? (at + 1) % DETAIL_TABS.length : event.key === "ArrowLeft" ? (at + last) % DETAIL_TABS.length : event.key === "Home" ? 0 : event.key === "End" ? last : null;
              if (target === null) return;
              event.preventDefault();
              const next = DETAIL_TABS[target] as DetailTab;
              setTab(next);
              tabRefs.current[next]?.focus();
            }}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-[13px] font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
              tab === item ? "border-ink text-ink" : "border-transparent text-ink-secondary hover:text-ink",
            )}
          >
            {t(TAB_LABEL[item])}
          </button>
        ))}
      </div>

      <div id="whatsapp-tab-panel" role="tabpanel" aria-labelledby={`whatsapp-tab-${tab}`} className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        {tab === "chats" ? (
          <WhatsAppChatsTab
            numberId={number.id}
            controls={controls}
            handlers={number.holders.filter((holder) => holder.role === "answers").map(({ id, name, kind }) => ({ id, name, kind }))}
          />
        ) : tab === "activity" ? (
          <WhatsAppActivityTab numberId={number.id} botName={controls.botName} />
        ) : (
          <>
            <section aria-labelledby="whatsapp-holders-title" className="flex flex-col gap-1">
              <h4 id="whatsapp-holders-title" className="text-[13px] font-semibold leading-5 text-ink">{t("apps.whatsapp.numbers.holders")}</h4>
              {number.holders.length === 0 ? (
                <p className="py-2 text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.numbers.noHolders")}</p>
              ) : (
                <ul className="flex flex-col">
                  {number.holders.map((holder) => (
                    <li key={holder.id} className="flex items-center gap-3 py-2">
                      <Initial name={holder.name} department={holder.kind === "department"} />
                      <div className="min-w-0">
                        <p className="truncate text-[14px] font-medium leading-5 text-ink">{holder.name}</p>
                        <p className="truncate text-[12px] leading-4 text-ink-tertiary">{holderLine(holder)}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <dl className="flex flex-col divide-y divide-hairline/40 border-t border-hairline/40">
              <Row label={t("apps.whatsapp.numbers.groups")} value={t(GROUPS_KEY[number.groups])} />
              <Row label={t("apps.whatsapp.numbers.private")} value={number.privateCount === 0 ? t("apps.whatsapp.numbers.private.none") : t("apps.whatsapp.numbers.private.count", { count: number.privateCount })} />
              <Row label={t("apps.whatsapp.numbers.dailyLimit")} value={number.dailyLimit} />
            </dl>
          </>
        )}
      </div>
    </div>
  );
}

function NumberList({ numbers, onOpen, onLink }: { numbers: readonly WhatsAppNumberView[]; onOpen: (id: string) => void; onLink: () => void }) {
  if (numbers.length === 0) {
    return (
      <div data-whatsapp-list="" tabIndex={-1} className="flex flex-1 flex-col items-center justify-center gap-3 py-10 text-center focus:outline-none">
        <p className="text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.numbers.empty")}</p>
        <button type="button" onClick={onLink} className={primaryPill}>{t("apps.whatsapp.link")}</button>
      </div>
    );
  }
  return (
    <ul data-whatsapp-list="" tabIndex={-1} className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto focus:outline-none">
      {numbers.map((number) => (
        <li key={number.id}>
          <button
            type="button"
            data-whatsapp-row={number.id}
            onClick={() => onOpen(number.id)}
            className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            <Initial name={number.name} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] font-medium leading-5 text-ink">{number.name}</span>
              <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] leading-4 text-ink-secondary">
                <PhoneAndStatus number={number} />
              </span>
              <span className="block truncate text-[12px] leading-4 text-ink-tertiary">
                {number.holders.length === 0 ? t("apps.whatsapp.numbers.noHolders") : number.holders.map((holder) => holder.name).join(", ")}
              </span>
            </span>
            <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:rotate-180" />
          </button>
        </li>
      ))}
    </ul>
  );
}

const PROBLEM_TEXT = {
  list: "apps.whatsapp.numbers.listFailed",
  rename: "apps.whatsapp.numbers.renameFailed",
  remove: "apps.whatsapp.numbers.removeFailed",
} as const satisfies Record<WhatsAppNumbersProblem["kind"], string>;

/**
 * The WhatsApp page: the linked numbers, and one number with who handles it. It shows what it is given
 * and changes nothing itself. While `suspended` (the Link a number dialog is open on top) it ignores the keyboard.
 */
export function WhatsAppNumbersPage({ open, first, controls, notice, suspended = false, onLink, onClose }: {
  open: boolean;
  /** The id of the number that the page opens on. Without it, the page opens on the list. */
  first?: string;
  controls: WhatsAppPageControls;
  /** What stands above the list of numbers. */
  notice?: ReactNode;
  suspended?: boolean;
  /** With a number: links that number again. */
  onLink: (again?: { id: string; name: string }) => void;
  onClose: () => void;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  // Where focus goes once the list is back on screen: the row just left, or the list after a removal.
  const returnFocus = useRef<{ row: string | null } | null>(null);
  const closeAction = useRef(onClose);
  closeAction.current = onClose;
  const { numbers, removed, problem } = controls;
  const number = numbers?.find((item) => item.id === selected) ?? null;
  const gone = selected !== null && numbers !== null && number === null;

  // Another window can remove the number that is open here.
  useEffect(() => {
    if (!gone) return;
    returnFocus.current ??= { row: null };
    setSelected(null);
  }, [gone]);

  useEffect(() => {
    const wanted = returnFocus.current;
    if (selected !== null || !wanted) return;
    returnFocus.current = null;
    const page = pageRef.current;
    const row = wanted.row ? page?.querySelector<HTMLElement>(`[data-whatsapp-row="${CSS.escape(wanted.row)}"]`) : null;
    (row ?? page?.querySelector<HTMLElement>("[data-whatsapp-list]"))?.focus();
  }, [selected]);

  useEffect(() => {
    if (!open) return undefined;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pageRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  // After the effect above, which must see the opener before the number takes the focus.
  useEffect(() => {
    setSelected(open ? first ?? null : null);
  }, [open, first]);

  useEffect(() => {
    if (!open || suspended) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        if (pageRef.current?.querySelector("[data-escape-first]")) return;
        event.preventDefault();
        event.stopPropagation();
        closeAction.current();
        return;
      }
      if (event.key !== "Tab") return;
      event.stopPropagation();
      const controlsInPage = [...(pageRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = controlsInPage[0];
      const last = controlsInPage[controlsInPage.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, suspended]);

  if (!open) return null;

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/55 p-4" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={pageRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="whatsapp-numbers-title"
        data-look="dialog"
        data-whatsapp-numbers={number ? "number" : "list"}
        className="flex h-[min(640px,100%)] w-full max-w-[560px] flex-col gap-4 rounded-2xl border border-hairline/50 bg-panel p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id="whatsapp-numbers-title" className="text-[15px] font-semibold text-ink">{t("apps.whatsapp.title")}</h2>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => onLink()} className={primaryPill}>{t("apps.whatsapp.link")}</button>
            <button type="button" onClick={onClose} aria-label={t("common.close")} className={iconButton}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        {number ? (
          <NumberDetail
            key={number.id}
            number={number}
            controls={controls}
            onRename={(typed) => controls.rename(number.id, typed)}
            onRemove={() => {
              controls.remove(number.id);
              returnFocus.current = { row: null };
              setSelected(null);
            }}
            onLinkAgain={() => onLink({ id: number.id, name: number.name })}
            onBack={() => {
              returnFocus.current = { row: number.id };
              setSelected(null);
            }}
          />
        ) : numbers ? (
          <>
            {notice}
            <NumberList numbers={numbers} onOpen={setSelected} onLink={() => onLink()} />
          </>
        ) : (
          <div data-whatsapp-list="" tabIndex={-1} className="flex flex-1 items-center justify-center py-10 focus:outline-none">
            {!problem && (
              <span role="status" className="inline-flex items-center gap-2 text-[13px] leading-5 text-ink-secondary">
                <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                {t("apps.whatsapp.link.waiting")}
              </span>
            )}
          </div>
        )}

        {problem && <p role="alert" className="text-[13px] leading-5 text-danger">{t(PROBLEM_TEXT[problem.kind], problem.kind === "list" ? {} : { name: problem.name })}</p>}

        {removed && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-xl bg-raised px-3 py-2 text-[13px] leading-5 text-ink">
            <span className="min-w-0 truncate">{t("apps.whatsapp.numbers.removed", { name: removed.name })}</span>
            <button type="button" onClick={controls.undoRemove} className={pill}>{t("common.undo")}</button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
