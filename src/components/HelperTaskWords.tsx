import { useEffect, useId, useRef, useState } from "react";

import { Select } from "@/components/Select";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sendsMessage, useSendKey } from "@/lib/send-key";
import type { LocaleKey } from "@/locales";
import { SUBAGENT_WORDS_MAX, type SubagentGroupTaskView } from "../../shared/subagent-group";

type Access = SubagentGroupTaskView["access"];
/** `planLine`: the line in the chat of the plan that a follow-up made. */
export type WordsSent = { ok: false } | { ok: true; planLine?: string };

/** The same file access as the task had comes first, then less. */
const LESS: Record<Access, readonly Access[]> = { write: ["write", "read", "none"], read: ["read", "none"], none: ["none"] };
const ACCESS_LABEL: Record<Access, LocaleKey> = { write: "helperTasks.words.sameFiles", read: "helperTasks.access.read", none: "helperTasks.access.none" };
const ended = (status: SubagentGroupTaskView["status"]) => status !== "queued" && status !== "running";
const SMALL = "text-[12px] leading-4 text-ink-secondary";

/** What the person can still say to one task: a message while it works, or a follow-up once it is done. What they typed stays
 * when the task ends meanwhile, however it ends. */
export function HelperTaskWords({ task, mode: now, busy, onSend, onShowPlan }: {
  task: SubagentGroupTaskView; mode: "message" | "followUp" | null; busy: boolean;
  onSend: (mode: "message" | "followUp", text: string, access: Access) => Promise<WordsSent>; onShowPlan: (line: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [access, setAccess] = useState<Access>(task.access);
  const [sent, setSent] = useState<{ mode: "message" | "followUp"; planLine?: string } | null>(null);
  const root = useRef<HTMLDivElement>(null), field = useRef<HTMLTextAreaElement>(null), opener = useRef<HTMLButtonElement>(null), plan = useRef<HTMLButtonElement>(null);
  const sendKey = useSendKey(), hintId = useId(), accessId = useId();
  // Before the next key, which a person who opened it with the keyboard may press at once.
  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  const last = useRef(now);
  useEffect(() => { if (now) last.current = now; }, [now]);
  // Nothing can be sent any more, but what was typed is still there to read and copy.
  const kept = !now && open && text !== "", mode = now ?? (kept ? last.current : null);
  if (!mode && !sent) return null;

  /** The next frame, once what gets the focus is drawn. Somewhere else in the app keeps the focus. */
  const focus = (target: () => HTMLElement | null) => requestAnimationFrame(() => {
    const active = document.activeElement;
    if (!active || active === document.body || active.contains(root.current) || root.current?.contains(active)) target()?.focus();
  });
  const close = () => {
    const card = root.current?.closest<HTMLElement>("[data-helper-tasks]") ?? null;
    setOpen(false);
    focus(() => opener.current ?? card);
  };
  async function send(): Promise<void> {
    if (!now || busy || !text.trim()) return;
    const answer = await onSend(now, text, access);
    if (!answer.ok) { focus(() => field.current); return; }
    setText("");
    setOpen(false);
    setSent({ mode: now, ...(answer.planLine ? { planLine: answer.planLine } : {}) });
    focus(() => plan.current ?? opener.current);
  }

  return (
    <div ref={root} className="flex flex-col gap-1 pt-0.5" data-helper-words={mode ?? undefined}>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {sent && !open && <p role="status" className={SMALL}>{t(sent.mode === "message" ? "helperTasks.words.sent" : "helperTasks.words.planned")}</p>}
        {sent?.planLine && !open && <button ref={plan} type="button" className="ui-button ui-button-sm touch:min-h-10" onClick={() => onShowPlan(sent.planLine!)}>{t("helperTasks.words.showPlan")}</button>}
        {mode && !open && (
          <button ref={opener} type="button" disabled={busy} aria-expanded={false} aria-label={t(mode === "message" ? "helperTasks.words.writeNamed" : "helperTasks.words.followUpNamed", { task: task.title })}
            className="ui-button ui-button-sm touch:min-h-10" onClick={() => { setSent(null); setOpen(true); }}>
            {t(mode === "message" ? "helperTasks.words.write" : "helperTasks.words.followUp")}
          </button>
        )}
      </div>
      {mode && open && (
        <form className="flex flex-col gap-2 rounded-lg bg-inset p-2" onSubmit={(event) => { event.preventDefault(); void send(); }}
          onKeyDown={(event) => { if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); } }}>
          <label className={cn("flex flex-col gap-1", SMALL)}>
            {t(mode === "message" ? "helperTasks.words.messageTo" : "helperTasks.words.followUpOn", { task: task.title })}
            <textarea ref={field} dir="auto" rows={3} value={text} readOnly={busy || kept} maxLength={SUBAGENT_WORDS_MAX[mode]} aria-describedby={hintId}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => { if (sendsMessage(event.nativeEvent, sendKey)) { event.preventDefault(); void send(); } }}
              className="w-full resize-y rounded-lg border border-hairline/50 bg-panel px-2 py-1.5 text-[13px] leading-[18px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-focus" />
          </label>
          <p id={hintId} role={kept ? "status" : undefined} className="text-[12px] leading-4 text-ink-tertiary">
            {t(kept ? (ended(task.status) ? "helperTasks.words.over" : "helperTasks.words.notNow") : mode === "message" ? "helperTasks.words.messageHint" : task.access === "write" ? "helperTasks.words.followUpHintFiles" : "helperTasks.words.followUpHint")}
            {!kept && mode === "followUp" && task.changes?.state === "kept" && ` ${t("helperTasks.words.followUpKept")}`}
          </p>
          {!kept && mode === "followUp" && task.access !== "none" && (
            <div className={cn("flex flex-wrap items-center gap-2", SMALL)}>
              <label htmlFor={accessId}>{t("helperTasks.words.access")}</label>
              <Select id={accessId} size="sm" value={access} disabled={busy} onChange={(event) => setAccess(event.target.value as Access)}>
                {LESS[task.access].map((one) => <option key={one} value={one}>{t(ACCESS_LABEL[one])}</option>)}
              </Select>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || kept || !text.trim()} className="ui-button ui-button-sm ui-button-primary touch:min-h-10">{t(mode === "message" ? "helperTasks.words.send" : "helperTasks.words.plan")}</button>
            <button type="button" disabled={busy} className="ui-button ui-button-sm touch:min-h-10" onClick={close}>{t("common.cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}

/** What the person wrote to the task while it worked. */
export function HelperTaskMessages({ messages }: { messages: readonly string[] }) {
  return (
    <div className={SMALL}>
      <p>{t("helperTasks.words.written")}</p>
      <ul className="flex flex-col gap-1 pt-1">
        {messages.map((text, index) => <li key={index} dir="auto" className="whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 text-ink">{text}</li>)}
      </ul>
    </div>
  );
}

/** What a follow-up gets with its instructions. */
export function HelperTaskEarlier({ earlier }: { earlier: NonNullable<SubagentGroupTaskView["earlier"]> }) {
  const part = (label: LocaleKey, text: string) => <><p className={cn("pt-2", SMALL)}>{t(label)}</p><p dir="auto">{text}</p></>;
  return earlier.map(({ instructions, messages, result }, index) => (
    <div key={index}>
      {part("helperTasks.earlier.asked", instructions)}
      {messages.length > 0 && part("helperTasks.words.written", messages.join("\n"))}
      {part("helperTasks.earlier.answered", result)}
    </div>
  ));
}
