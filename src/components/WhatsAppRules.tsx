import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronUp, Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { WhatsAppRuleProblem } from "@/lib/whatsapp-numbers";
import { Select } from "./Select";
import type { WhatsAppPeople } from "./WhatsAppHolders";
import { ChatChoices, hintClass, iconButton, labelClass, pill, primaryPill } from "./WhatsAppParts";
import {
  WHATSAPP_MAX_RULE_CHATS,
  WHATSAPP_MAX_RULE_NAME_CHARS,
  WHATSAPP_MAX_RULE_NAMES,
  WHATSAPP_MAX_RULES,
  type WhatsAppRuleChange,
  whatsappRuleNames,
} from "../../shared/whatsapp-number-settings";
import type { WhatsAppNumberView, WhatsAppRule } from "../../shared/whatsapp-numbers";

type SaveRule = (change: WhatsAppRuleChange) => Promise<WhatsAppRuleProblem | null>;

const PROBLEM_TEXT = {
  no_holder: "apps.whatsapp.rule.noHolder",
  taken: "apps.whatsapp.rule.taken",
  gone: "apps.whatsapp.rule.gone",
  no_chat: "apps.whatsapp.holder.noChat",
  full: "apps.whatsapp.rule.full",
  failed: "apps.whatsapp.link.saveFailed",
} as const satisfies Record<WhatsAppRuleProblem, string>;

const problemText = (problem: WhatsAppRuleProblem) => t(PROBLEM_TEXT[problem], problem === "full" ? { max: WHATSAPP_MAX_RULES } : {});

const holderName = (number: WhatsAppNumberView, rule: WhatsAppRule): string =>
  number.holders.find(({ id }) => id === rule.holder)?.name ?? t("apps.whatsapp.numbers.holderGone");

const conditionText = (rule: WhatsAppRule): string =>
  rule.mentions ? t("apps.whatsapp.rule.mentions", { names: rule.mentions.join(", ") }) : t("apps.whatsapp.numbers.scope.chosen", { count: rule.chats?.length ?? 0 });

/** The rules in their order, with buttons to move each one. */
export function WhatsAppRulesSection({ number, onChange, onOpen }: {
  number: WhatsAppNumberView;
  onChange: SaveRule;
  /** `index`: the place of the rule in the list. */
  onOpen: (rule: WhatsAppRule | "new", index: number) => void;
}) {
  /** The order on the screen while the server does not have it yet. */
  const [order, setOrder] = useState<readonly string[] | null>(null);
  const [problem, setProblem] = useState<WhatsAppRuleProblem | null>(null);
  const [said, setSaid] = useState("");
  /** The moves go out one after another. One that fails takes the later ones back too. */
  const moves = useRef({ last: Promise.resolve(), open: 0, failed: false });
  const pressed = useRef<{ id: string; by: -1 | 1 } | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const placeOf = (id: string): number => order?.indexOf(id) ?? -1;
  const rules = order === null ? number.rules : [...number.rules].sort((one, other) => (placeOf(one.id) + 1 || Infinity) - (placeOf(other.id) + 1 || Infinity) || 0);
  const last = rules.at(-1);

  // A browser takes the focus from an element that moves in the page.
  useLayoutEffect(() => {
    if (pressed.current === null) return;
    const { id, by } = pressed.current;
    pressed.current = null;
    listRef.current?.querySelector<HTMLElement>(`[data-whatsapp-rule="${CSS.escape(id)}"] [data-move="${by}"]`)?.focus();
  }, [order]);

  const move = (index: number, by: -1 | 1) => {
    const to = index + by, rule = rules[index];
    if (!rule || to < 0 || to >= rules.length) return;
    const ids = rules.map(({ id }) => id);
    ids.splice(index, 1);
    ids.splice(to, 0, rule.id);
    const before = ids[to + 1] ?? null;
    pressed.current = { id: rule.id, by };
    setOrder(ids);
    setProblem(null);
    setSaid(t("apps.whatsapp.rule.moved", { position: to + 1, count: ids.length }));
    const queue = moves.current;
    queue.open += 1;
    queue.last = queue.last.then(async () => {
      const failure = queue.failed ? null : await onChange({ action: "move", rule: rule.id, before });
      queue.open -= 1;
      if (failure) {
        queue.failed = true;
        setProblem(failure);
        setSaid("");
      }
      if (queue.open > 0) return;
      queue.failed = false;
      setOrder(null);
    });
  };

  return (
    <section aria-labelledby="whatsapp-rules-title" data-whatsapp-rules="" className="flex flex-col gap-1">
      <h4 id="whatsapp-rules-title" className="text-[13px] font-semibold leading-5 text-ink">{t("apps.whatsapp.rules.title")}</h4>
      <p className={hintClass}>{t("apps.whatsapp.rules.hint")}</p>
      {rules.length === 0 ? (
        <p className="py-2 text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.rules.empty")}</p>
      ) : (
        <ol ref={listRef} className="flex flex-col">
          {rules.map((rule, index) => (
            <li key={rule.id} data-whatsapp-rule={rule.id} className="flex items-center gap-1">
              <button
                type="button"
                data-whatsapp-rule-row={index}
                onClick={() => onOpen(rule, index)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
              >
                <span className="w-5 shrink-0 text-center text-[13px] leading-5 text-ink-tertiary tabular-nums">{index + 1}</span>
                <span className="min-w-0 flex-1">
                  <span dir="auto" className="block truncate text-[14px] font-medium leading-5 text-ink">{holderName(number, rule)}</span>
                  <span dir="auto" className="block truncate text-[12px] leading-4 text-ink-tertiary">{conditionText(rule)}</span>
                  {rule.skipped && <span className="block text-[12px] leading-4 text-warning">{t("apps.whatsapp.rule.skipped")}</span>}
                </span>
              </button>
              {([-1, 1] as const).map((by) => (
                <button
                  key={by}
                  type="button"
                  data-move={by}
                  // Not `disabled`: a button that the person just used keeps the focus at the end of the list.
                  aria-disabled={index + by < 0 || index + by >= rules.length}
                  aria-label={t(by === -1 ? "apps.whatsapp.rule.up" : "apps.whatsapp.rule.down", { position: index + 1 })}
                  onClick={() => move(index, by)}
                  className={cn(iconButton, "aria-disabled:opacity-40 aria-disabled:hover:bg-transparent")}
                >
                  {by === -1 ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                </button>
              ))}
            </li>
          ))}
        </ol>
      )}
      {last && <p className={hintClass}>{last.skipped ? t("apps.whatsapp.rules.nobodyElse") : t("apps.whatsapp.rules.everyoneElse", { name: holderName(number, last) })}</p>}
      <p role="status" className="sr-only">{said}</p>
      {problem && <p role="alert" className="text-[13px] leading-5 text-danger">{problemText(problem)}</p>}
      <button type="button" data-whatsapp-rule-row="new" onClick={() => onOpen("new", rules.length)} className={cn(pill, "mt-1 self-start")}>
        <Plus size={14} aria-hidden="true" />
        {t("apps.whatsapp.rule.add")}
      </button>
    </section>
  );
}

/** Adds a rule to a number, or changes one that is there. */
export function WhatsAppRuleSheet({ number, rule, people, onSave, onBack }: {
  number: WhatsAppNumberView;
  /** Missing: a new one. */
  rule?: WhatsAppRule;
  people: WhatsAppPeople;
  onSave: SaveRule;
  onBack: () => void;
}) {
  const options = number.holders.filter(({ id, kind, role }) => role === "answers" && (kind === "bot" ? people.bots : people.departments).some((one) => one.id === id));
  const [picked, setPicked] = useState(rule?.holder ?? options[0]?.id ?? "");
  const [by, setBy] = useState<"chats" | "mentions">(rule?.mentions ? "mentions" : "chats");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(rule?.chats));
  const [typed, setTyped] = useState(rule?.mentions?.join(", ") ?? "");
  const [refused, setRefused] = useState(0);
  const [problem, setProblem] = useState<WhatsAppRuleProblem | null>(null);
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

  const saved = rule && number.rules.find(({ id }) => id === rule.id)?.chats;
  const holder = options.find(({ id }) => id === picked);
  const names = whatsappRuleNames(typed.split(","));
  const namesFit = names.length <= WHATSAPP_MAX_RULE_NAMES && names.every((name) => name.length <= WHATSAPP_MAX_RULE_NAME_CHARS);
  const ready = holder !== undefined && (by === "chats" ? chosen.size > 0 : names.length > 0 && namesFit);
  const save = async (change: WhatsAppRuleChange) => {
    setBusy(true);
    setProblem(null);
    const result = await onSave(change);
    if (!mounted.current) return;
    setBusy(false);
    if (result === "no_chat") setRefused((times) => times + 1);
    if (result === null) onBack();
    else setProblem(result);
  };

  return (
    <form
      data-escape-first=""
      data-whatsapp-rule-sheet=""
      aria-labelledby="whatsapp-rule-title"
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || busy) return;
        const settings = { holder: holder.id, ...(by === "chats" ? { chats: [...chosen] } : { mentions: names }) };
        void save(rule ? { action: "change", rule: rule.id, ...settings } : { action: "add", ...settings });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onBack();
      }}
    >
      <div className="flex items-center gap-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("apps.whatsapp.rule.back")} className={iconButton}>
          <ChevronLeft size={18} aria-hidden="true" className="rtl:rotate-180" />
        </button>
        <h4 id="whatsapp-rule-title" className="min-w-0 truncate text-[14px] font-semibold leading-5 text-ink">{t(rule ? "apps.whatsapp.rule.change" : "apps.whatsapp.rule.add")}</h4>
      </div>

      {options.length === 0 ? (
        <p className="text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.rule.nobody")}</p>
      ) : (
        <>
          <fieldset className="flex flex-col gap-2">
            <legend className={cn(labelClass, "mb-1.5")}>{t("apps.whatsapp.rule.when")}</legend>
            {(["chats", "mentions"] as const).map((value) => (
              <label key={value} className="flex cursor-pointer items-center gap-2.5 text-[13px] leading-5 text-ink">
                <input type="radio" name="whatsapp-rule-by" value={value} checked={by === value} onChange={() => setBy(value)} className="size-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus" />
                {t(value === "chats" ? "apps.whatsapp.rule.byChats" : "apps.whatsapp.rule.byMentions")}
              </label>
            ))}
          </fieldset>
          {by === "chats" ? (
            <ChatChoices numberId={number.id} names={{ bots: people.bots, number: number.name }} chosen={chosen} saved={saved} refused={refused} max={WHATSAPP_MAX_RULE_CHATS} onChange={setChosen} />
          ) : (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="whatsapp-rule-names" className={labelClass}>{t("apps.whatsapp.rule.names")}</label>
              <input
                id="whatsapp-rule-names"
                value={typed}
                aria-invalid={!namesFit}
                aria-describedby="whatsapp-rule-names-hint"
                onChange={(event) => setTyped(event.target.value)}
                className="h-8 rounded-lg bg-raised px-3 text-[13px] text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              />
              <p id="whatsapp-rule-names-hint" className={namesFit ? hintClass : "text-[12px] leading-4 text-danger"}>{t("apps.whatsapp.rule.names.hint", { max: WHATSAPP_MAX_RULE_NAMES, chars: WHATSAPP_MAX_RULE_NAME_CHARS })}</p>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="whatsapp-rule-holder" className={labelClass}>{t("apps.whatsapp.rule.answers")}</label>
            <Select id="whatsapp-rule-holder" value={holder?.id ?? ""} onChange={(event) => setPicked(event.target.value)}>
              {!holder && <option value="" disabled>{t("apps.whatsapp.rule.choose")}</option>}
              {options.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
            <p className={hintClass}>{t("apps.whatsapp.rule.lastNote")}</p>
          </div>
        </>
      )}

      {problem && <p role="alert" className="text-[13px] leading-5 text-danger">{problemText(problem)}</p>}

      <div className="flex flex-wrap items-center gap-2">
        {options.length > 0 && <button type="submit" disabled={busy || !ready} className={primaryPill}>{t("common.save")}</button>}
        <button type="button" onClick={onBack} className={pill}>{t("common.cancel")}</button>
        {rule && <button type="button" disabled={busy} onClick={() => void save({ action: "remove", rule: rule.id })} className={cn(pill, "ms-auto")}>{t("apps.whatsapp.rule.remove")}</button>}
      </div>
    </form>
  );
}
