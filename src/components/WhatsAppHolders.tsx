import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Loader2, Lock, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useWhatsAppChatChoices, type WhatsAppNames } from "@/lib/whatsapp-chats";
import type { WhatsAppHolderProblem, WhatsAppNumbersControls } from "@/lib/whatsapp-numbers";
import { Select } from "./Select";
import { PickSwitch, SCOPE_TEXT } from "./WhatsAppLinkWho";
import { WHATSAPP_SETUP_SCOPES, type WhatsAppSetupBot, type WhatsAppSetupDepartment } from "../../shared/whatsapp-link-setup";
import { WHATSAPP_MAX_CHOSEN, WHATSAPP_MAX_DAILY_LIMIT, type WhatsAppHolderChange, type WhatsAppNumberChange } from "../../shared/whatsapp-number-settings";
import type { WhatsAppChatScope, WhatsAppGroupsMode, WhatsAppHolder, WhatsAppHolderRole, WhatsAppNumberView, WhatsAppPick } from "../../shared/whatsapp-numbers";

/** Who can handle a number. */
export interface WhatsAppPeople {
  bots: readonly WhatsAppSetupBot[];
  departments: readonly WhatsAppSetupDepartment[];
}

const pill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";
const primaryPill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";
const iconButton = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const labelClass = "text-[13px] font-medium leading-5 text-ink";
const hintClass = "text-[12px] leading-4 text-ink-tertiary";

const GROUPS: readonly WhatsAppGroupsMode[] = ["mentioned", "never", "always"];
const ROLES: readonly WhatsAppHolderRole[] = ["answers", "send", "read"];

const PROBLEM_TEXT = {
  no_holder: "apps.whatsapp.link.saveGone",
  taken: "apps.whatsapp.holder.taken",
  gone: "apps.whatsapp.holder.gone",
  no_chat: "apps.whatsapp.holder.noChat",
  failed: "apps.whatsapp.link.saveFailed",
} as const satisfies Record<WhatsAppHolderProblem, string>;

export function Initial({ name, department }: { name: string; department?: boolean }) {
  return (
    <span aria-hidden="true" className={cn("flex size-9 shrink-0 items-center justify-center bg-raised text-[14px] font-semibold text-ink-secondary", department ? "rounded-lg" : "rounded-full")}>
      {[...name.trim()][0]?.toUpperCase() ?? ""}
    </span>
  );
}

function holderLine(holder: WhatsAppHolder): string {
  const parts = [
    t(`apps.whatsapp.numbers.role.${holder.role}` as const),
    holder.scope === "chosen" ? t("apps.whatsapp.numbers.scope.chosen", { count: holder.chosenCount ?? 0 }) : t(`apps.whatsapp.numbers.scope.${holder.scope}` as const),
  ];
  if (holder.pick) parts.push(t(holder.pick === "free" ? "apps.whatsapp.numbers.pick.free" : "apps.whatsapp.numbers.pick.turns"));
  return parts.join(" · ");
}

const keyOf = ({ kind, id }: Pick<WhatsAppHolder, "kind" | "id">): string => `${kind}:${id}`;

/** The chats of the number with a box each. A chosen chat that is not in the list yet stays chosen. */
function ChatChoices({ numberId, names, chosen, onChange }: { numberId: string; names: WhatsAppNames; chosen: ReadonlySet<string>; onChange: (chosen: ReadonlySet<string>) => void }) {
  const { chats, more, failed, showMore } = useWhatsAppChatChoices(numberId, names);
  const full = chosen.size >= WHATSAPP_MAX_CHOSEN;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className={cn(labelClass, "mb-1.5")}>{t("apps.whatsapp.numbers.scope.chosen", { count: chosen.size })}</legend>
      {chats === null && !failed && (
        <p role="status" className="inline-flex items-center gap-2 text-[13px] leading-5 text-ink-secondary">
          <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          {t("apps.whatsapp.link.waiting")}
        </p>
      )}
      {failed && <p role="alert" className="text-[12px] leading-4 text-danger">{t("apps.whatsapp.holder.chatsFailed")}</p>}
      {chats?.length === 0 && <p className={hintClass}>{t("apps.whatsapp.chats.empty")}</p>}
      {chats && chats.length > 0 && (
        <ul className="flex flex-col rounded-xl border border-hairline/40 p-1">
          {chats.map((chat) => {
            const checked = chosen.has(chat.id);
            return (
              <li key={chat.id}>
                <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] leading-5 text-ink hover:bg-raised/60">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full && !checked}
                    onChange={() => {
                      const next = new Set(chosen);
                      if (!next.delete(chat.id)) next.add(chat.id);
                      onChange(next);
                    }}
                    className="size-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  />
                  <span dir="auto" className="min-w-0 truncate">{chat.name}</span>
                  {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {more && <button type="button" onClick={showMore} className={cn(pill, "self-start")}>{t("apps.whatsapp.chats.more")}</button>}
      {chosen.size === 0 && <p className={hintClass}>{t("apps.whatsapp.holder.chooseOne")}</p>}
    </fieldset>
  );
}

/** Adds a bot or a department to a number, or changes one that is there. */
function HolderSheet({ number, holder, people, onSave, onBack }: {
  number: WhatsAppNumberView;
  /** Missing: a new one. */
  holder?: WhatsAppHolder;
  people: WhatsAppPeople;
  onSave: (change: WhatsAppHolderChange) => Promise<WhatsAppHolderProblem | null>;
  onBack: () => void;
}) {
  const bots = people.bots.filter(({ id }) => !number.holders.some((one) => one.id === id));
  const departments = people.departments.filter(({ id }) => !number.holders.some((one) => one.id === id));
  const options = [...bots.map(({ id }) => ({ kind: "bot" as const, id })), ...departments.map(({ id }) => ({ kind: "department" as const, id }))];
  const [picked, setPicked] = useState(options[0] === undefined ? "" : keyOf(options[0]));
  const [role, setRole] = useState<WhatsAppHolderRole>(holder?.role ?? "answers");
  const [scope, setScope] = useState<WhatsAppChatScope>(holder?.scope ?? "all");
  const [pick, setPick] = useState<WhatsAppPick>(holder?.pick ?? "free");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(holder?.chosen));
  const [problem, setProblem] = useState<WhatsAppHolderProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    backRef.current?.focus();
    return () => {
      mounted.current = false;
    };
  }, []);

  // Another window can add the one that is picked here.
  const who = holder ?? options.find((option) => keyOf(option) === picked) ?? options[0];
  const isGone = holder !== undefined && !(holder.kind === "bot" ? people.bots : people.departments).some(({ id }) => id === holder.id);
  const save = async (change: WhatsAppHolderChange) => {
    setBusy(true);
    setProblem(null);
    const result = await onSave(change);
    if (!mounted.current) return;
    setBusy(false);
    if (result === null) onBack();
    else setProblem(result);
  };

  return (
    <form
      data-escape-first=""
      data-whatsapp-holder={holder?.id ?? ""}
      aria-labelledby="whatsapp-holder-title"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!who || busy) return;
        const base = { action: holder ? "change" as const : "add" as const, id: who.id, role, scope, ...(scope === "chosen" ? { chats: [...chosen] } : {}) };
        void save(who.kind === "bot" ? { ...base, kind: "bot" } : { ...base, kind: "department", pick });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onBack();
      }}
    >
      <div className="flex items-center gap-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("apps.whatsapp.holder.back")} className={iconButton}>
          <ChevronLeft size={18} aria-hidden="true" className="rtl:rotate-180" />
        </button>
        <h4 id="whatsapp-holder-title" dir="auto" className="min-w-0 truncate text-[14px] font-semibold leading-5 text-ink">{holder?.name ?? t("apps.whatsapp.holder.add")}</h4>
      </div>

      {isGone ? (
        <p className="text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.holder.goneNote")}</p>
      ) : !who ? (
        <p className="text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.holder.nobodyLeft")}</p>
      ) : (
        <>
          {!holder && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="whatsapp-holder-who" className={labelClass}>{t("apps.whatsapp.holder.who")}</label>
              <Select id="whatsapp-holder-who" value={keyOf(who)} onChange={(event) => setPicked(event.target.value)}>
                {bots.length > 0 && (
                  <optgroup label={t("apps.whatsapp.holder.bots")}>
                    {bots.map(({ id, name }) => <option key={id} value={keyOf({ kind: "bot", id })}>{name}</option>)}
                  </optgroup>
                )}
                {departments.length > 0 && (
                  <optgroup label={t("apps.whatsapp.holder.departments")}>
                    {departments.map(({ id, name, members }) => (
                      <option key={id} value={keyOf({ kind: "department", id })}>{t("apps.whatsapp.link.who.departmentOption", { name, members: members.join(", ") })}</option>
                    ))}
                  </optgroup>
                )}
              </Select>
            </div>
          )}

          <fieldset className="flex flex-col gap-2">
            <legend className={cn(labelClass, "mb-1.5")}>{t("apps.whatsapp.holder.role")}</legend>
            {ROLES.map((value) => (
              <label key={value} className="flex cursor-pointer items-start gap-2.5">
                <input type="radio" name="whatsapp-holder-role" value={value} checked={role === value} onChange={() => setRole(value)} className="mt-0.5 size-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus" />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[13px] font-medium leading-5 text-ink">{t(`apps.whatsapp.numbers.role.${value}` as const)}</span>
                  <span className={hintClass}>{t(`apps.whatsapp.holder.role.${value}` as const)}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {who.kind === "department" && (
            <div className="flex flex-col gap-1.5">
              <p className={labelClass}>{t("apps.whatsapp.link.who.pick")}</p>
              <PickSwitch value={pick} onChange={setPick} />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="whatsapp-holder-scope" className={labelClass}>{t("apps.whatsapp.link.scope")}</label>
            <Select id="whatsapp-holder-scope" value={scope} onChange={(event) => setScope(event.target.value as WhatsAppChatScope)}>
              {WHATSAPP_SETUP_SCOPES.map((value) => <option key={value} value={value}>{t(SCOPE_TEXT[value])}</option>)}
            </Select>
          </div>
          {scope === "chosen" && <ChatChoices numberId={number.id} names={{ bots: people.bots, number: number.name }} chosen={chosen} onChange={setChosen} />}
        </>
      )}

      {problem && <p role="alert" className="text-[13px] leading-5 text-danger">{t(PROBLEM_TEXT[problem])}</p>}

      <div className="flex flex-wrap items-center gap-2">
        {who && !isGone && <button type="submit" disabled={busy || (scope === "chosen" && chosen.size === 0)} className={primaryPill}>{t("common.save")}</button>}
        <button type="button" onClick={onBack} className={pill}>{t("common.cancel")}</button>
        {holder && <button type="button" disabled={busy} onClick={() => void save({ action: "remove", kind: holder.kind, id: holder.id })} className={cn(pill, "ms-auto")}>{t("apps.whatsapp.holder.remove")}</button>}
      </div>
    </form>
  );
}

function Row({ label, hint, hintId, children }: { label: ReactNode; hint?: string; hintId?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0 text-[13px] leading-5 text-ink">
        {label}
        {hint && <p id={hintId} className={hintClass}>{hint}</p>}
      </div>
      <div className="flex min-w-0 shrink-0 items-center gap-2 text-end text-[13px] leading-5 text-ink-secondary tabular-nums">{children}</div>
    </div>
  );
}

function DailyLimit({ value, disabled, onSave }: { value: number; disabled: boolean; onSave: (value: number) => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const shown = typed ?? String(value);
  const wanted = /^\d{1,3}$/u.test(shown) && Number(shown) <= WHATSAPP_MAX_DAILY_LIMIT ? Number(shown) : null;
  const changed = typed !== null && wanted !== value;
  return (
    <form
      {...(changed ? { "data-escape-first": "" } : {})}
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (wanted === null || disabled) return;
        setTyped(null);
        if (wanted !== value) onSave(wanted);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !changed) return;
        event.stopPropagation();
        setTyped(null);
      }}
    >
      {changed && <button type="submit" disabled={disabled || wanted === null} className={primaryPill}>{t("common.save")}</button>}
      <input
        id="whatsapp-daily-limit"
        type="number"
        inputMode="numeric"
        min={0}
        max={WHATSAPP_MAX_DAILY_LIMIT}
        step={1}
        value={shown}
        aria-invalid={wanted === null}
        aria-describedby="whatsapp-daily-limit-hint"
        onChange={(event) => setTyped(event.target.value)}
        className="h-8 w-20 rounded-lg bg-raised px-3 text-end text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      />
    </form>
  );
}

/** The Who handles it tab of one number: its bots and departments with a sheet for each one, and the settings of the number. */
export function WhatsAppHoldersTab({ number, people, controls }: {
  number: WhatsAppNumberView;
  people: WhatsAppPeople;
  controls: Pick<WhatsAppNumbersControls, "change" | "setHolder">;
}) {
  /** The key of the holder with an open sheet, `new` for a new one, or null. */
  const [sheet, setSheet] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<string | null>(null);
  const open = sheet === null || sheet === "new" ? undefined : number.holders.find((holder) => keyOf(holder) === sheet);
  const shown = sheet !== null && (sheet === "new" || open !== undefined);
  // The one of the open sheet can be removed here or in another window.
  useEffect(() => {
    if (sheet !== null && !shown) setSheet(null);
  }, [sheet, shown]);
  useEffect(() => {
    if (shown || returnTo.current === null) return;
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-whatsapp-holder-row="${CSS.escape(returnTo.current)}"]`);
    returnTo.current = null;
    (row ?? rootRef.current?.querySelector<HTMLElement>("[data-whatsapp-holder-row=new]"))?.focus();
  }, [shown]);

  const openSheet = (key: string) => {
    returnTo.current = key;
    setSheet(key);
  };
  const change = async (what: WhatsAppNumberChange) => {
    setSaving(true);
    setFailed(false);
    const saved = await controls.change(number.id, what);
    setSaving(false);
    setFailed(!saved);
  };

  if (shown) {
    return (
      <HolderSheet
        key={sheet}
        number={number}
        {...(open === undefined ? {} : { holder: open })}
        people={people}
        onSave={(what) => controls.setHolder(number.id, what)}
        onBack={() => setSheet(null)}
      />
    );
  }
  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <section aria-labelledby="whatsapp-holders-title" className="flex flex-col gap-1">
        <h4 id="whatsapp-holders-title" className="text-[13px] font-semibold leading-5 text-ink">{t("apps.whatsapp.numbers.holders")}</h4>
        {number.holders.length === 0 ? (
          <p className="py-2 text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.numbers.noHolders")}</p>
        ) : (
          <ul className="flex flex-col">
            {number.holders.map((holder) => (
              <li key={keyOf(holder)}>
                <button
                  type="button"
                  data-whatsapp-holder-row={keyOf(holder)}
                  onClick={() => openSheet(keyOf(holder))}
                  className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
                >
                  <Initial name={holder.name} department={holder.kind === "department"} />
                  <span className="min-w-0 flex-1">
                    <span dir="auto" className="block truncate text-[14px] font-medium leading-5 text-ink">{holder.name}</span>
                    <span className="block truncate text-[12px] leading-4 text-ink-tertiary">{holderLine(holder)}</span>
                  </span>
                  <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:rotate-180" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <button type="button" data-whatsapp-holder-row="new" onClick={() => openSheet("new")} className={cn(pill, "mt-1 self-start")}>
          <Plus size={14} aria-hidden="true" />
          {t("apps.whatsapp.holder.add")}
        </button>
      </section>

      <div className="flex flex-col divide-y divide-hairline/40 border-t border-hairline/40">
        <Row label={<label htmlFor="whatsapp-groups">{t("apps.whatsapp.numbers.groups")}</label>}>
          <Select id="whatsapp-groups" size="sm" disabled={saving} value={number.groups} onChange={(event) => void change({ groups: event.target.value as WhatsAppGroupsMode })}>
            {GROUPS.map((mode) => <option key={mode} value={mode}>{t(`apps.whatsapp.numbers.groups.${mode}` as const)}</option>)}
          </Select>
        </Row>
        <Row label={t("apps.whatsapp.numbers.private")} hint={t("apps.whatsapp.numbers.private.hint")}>
          {number.privateCount === 0 ? t("apps.whatsapp.numbers.private.none") : t("apps.whatsapp.numbers.private.count", { count: number.privateCount })}
        </Row>
        <Row label={<label htmlFor="whatsapp-daily-limit">{t("apps.whatsapp.numbers.dailyLimit")}</label>} hint={t("apps.whatsapp.numbers.dailyLimit.hint", { max: WHATSAPP_MAX_DAILY_LIMIT })} hintId="whatsapp-daily-limit-hint">
          <DailyLimit value={number.dailyLimit} disabled={saving} onSave={(dailyLimit) => void change({ dailyLimit })} />
        </Row>
      </div>
      {failed && <p role="alert" className="text-[13px] leading-5 text-danger">{t("apps.whatsapp.link.saveFailed")}</p>}
    </div>
  );
}
