import { Ban, Check, ChevronDown, Circle, Loader2, Square, X } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { engineDisplayName } from "@/lib/engine-name";
import { t } from "@/lib/i18n";
import { modelLabel } from "@/lib/model-label";
import { variantSuffix } from "@/lib/simple-model-menu";
import { settingsOpenAction, settingsPlaceTarget } from "@/lib/ui-place-open";
import type { LocaleKey } from "@/locales";
import { knownInstances } from "@/state/known-instances";
import { api, ApiError, useStore, type InstanceInfo, type Message } from "@/state/store";
import { HelperTaskChanges, type FilesTrouble } from "@/components/HelperTaskChanges";
import { HelperTaskEarlier, HelperTaskMessages, HelperTaskWords, type WordsSent } from "@/components/HelperTaskWords";
import type { SubagentGroupFollowUpAnswer, SubagentGroupField, SubagentGroupPhase, SubagentGroupTaskStatus, SubagentGroupTaskView, SubagentGroupView } from "../../shared/subagent-group";

type Line = NonNullable<SubagentGroupField["subagentGroup"]>;
type Trouble = { text: string; tasks?: ReadonlySet<string>; /** Only a new proposal can go on. */ final?: true; /** The files of one task that stood in the way. */ files?: FilesTrouble & { taskId: string } };
type Action = "approve" | "stop" | "message" | "follow-up" | "bring" | "discard";

const BUTTON = "ui-button ui-button-md touch:min-h-10";
const ORDER: Record<SubagentGroupPhase, number> = { proposed: 0, running: 1, withdrawn: 2, done: 2 };
const STATUS: Record<SubagentGroupTaskStatus, { label: LocaleKey; Icon: typeof Check; look: string }> = {
  queued: { label: "helperTasks.status.queued", Icon: Circle, look: "text-ink-tertiary" },
  running: { label: "helperTasks.status.running", Icon: Loader2, look: "text-ink-secondary motion-safe:animate-spin" },
  completed: { label: "helperTasks.status.completed", Icon: Check, look: "text-success" },
  failed: { label: "helperTasks.status.failed", Icon: X, look: "text-danger" },
  cancelled: { label: "helperTasks.status.cancelled", Icon: Square, look: "text-ink-tertiary" },
  skipped: { label: "helperTasks.status.skipped", Icon: Ban, look: "text-ink-tertiary" },
};
const REFUSED: Record<string, LocaleKey> = {
  not_yours: "helperTasks.error.notYours",
  unreadable: "helperTasks.error.unreadable",
  plan_changed: "helperTasks.error.planChanged",
  withdrawn: "helperTasks.error.withdrawn",
  held: "helperTasks.error.held",
  provider_changed: "helperTasks.error.providerChanged",
  over: "helperTasks.error.over",
  ended: "helperTasks.error.ended",
  not_ready: "helperTasks.error.notReady",
  takes_none: "helperTasks.words.takesNone",
  not_taken: "helperTasks.error.notTaken",
  unsure: "helperTasks.error.unsure",
  changed: "helperTasks.error.changed",
  too_many: "helperTasks.error.tooMany",
  not_done: "helperTasks.error.notDone",
  more_access: "helperTasks.error.moreAccess",
  plan_waits: "helperTasks.error.planWaits",
  spend_cap: "helperTasks.error.spendCap",
  not_here: "helperTasks.error.notHere",
  running: "helperTasks.error.running",
  no_changes: "helperTasks.error.noChanges",
  no_writes: "helperTasks.error.noWrites",
  folder_changed: "helperTasks.error.folderChanged",
  failed: "helperTasks.error.failed",
};
const REASON: Record<string, LocaleKey> = {
  unknown_provider: "helperTasks.reason.unknown_provider",
  model_not_offered: "helperTasks.reason.model_not_offered",
  ambiguous: "helperTasks.reason.ambiguous",
  not_approved: "helperTasks.reason.not_approved",
  denied_by_policy: "helperTasks.reason.denied_by_policy",
  unavailable: "helperTasks.reason.unavailable",
  signed_out: "helperTasks.reason.signed_out",
  model_blocked: "helperTasks.reason.model_blocked",
  cli_update_needed: "helperTasks.reason.cli_update_needed",
  effort_unsupported: "helperTasks.reason.effort_unsupported",
  variant_unsupported: "helperTasks.reason.variant_unsupported",
  access_unsupported: "helperTasks.reason.access_unsupported",
  level_unsupported: "helperTasks.reason.level_unsupported",
  account_unknown: "helperTasks.reason.account_unknown",
  level_not_allowed: "helperTasks.reason.level_not_allowed",
  writes_not_allowed: "helperTasks.reason.writes_not_allowed",
};

const ended = (status: SubagentGroupTaskStatus) => status !== "queued" && status !== "running";
const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

function troubleOf(failure: unknown, action: Action, taskId: string | undefined): Trouble {
  const body = failure instanceof ApiError ? failure.body : undefined;
  if (failure instanceof ApiError && failure.status === 404) return { text: t("helperTasks.gone"), final: true };
  const reason = typeof body?.reason === "string" ? body.reason : "";
  // Without an answer of Seira itself nobody knows whether the task got the words: a proxy in between answers 502 or 504 too.
  if (action === "message" && (!(failure instanceof ApiError) || (failure.status >= 500 && !Object.hasOwn(REFUSED, reason)))) return { text: t("helperTasks.error.unsure") };
  if ((reason === "conflict" || reason === "partly") && taskId !== undefined && Array.isArray(body?.files)) return { text: "", files: { taskId, reason, files: body.files.filter((file) => typeof file === "string") } };
  if (reason === "not_possible") {
    const why = typeof body?.problem === "string" && Object.hasOwn(REASON, body.problem) ? REASON[body.problem]! : null;
    return { text: why ? t("helperTasks.error.notPossibleWhy", { reason: t(why) }) : t("helperTasks.error.notPossible") };
  }
  const key = action !== "approve" && reason === "not_yours" ? (action === "stop" ? "helperTasks.error.notYoursToStop" : action === "bring" || action === "discard" ? "helperTasks.error.notYoursToDecide" : "helperTasks.error.notYoursToWrite") : Object.hasOwn(REFUSED, reason) ? REFUSED[reason]! : "helperTasks.error.action";
  if (reason !== "provider_changed") return { text: t(key) };
  const tasks = Array.isArray(body?.tasks) ? body.tasks as Array<{ taskId?: unknown }> : [];
  return { text: t(key), tasks: new Set(tasks.flatMap(({ taskId }) => (typeof taskId === "string" ? [taskId] : []))), final: true };
}

/** The group as the server last described it. An answer that was asked for before the newest one shown is dropped. */
function useGroup({ id, phase, tasks, kept = 0 }: Line) {
  const [view, setView] = useState<SubagentGroupView | null>(null);
  const [failed, setFailed] = useState<"failed" | "gone" | "unreadable" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const asked = useRef(0), shown = useRef(0);
  const ask = async <Answer extends SubagentGroupView>(request: () => Promise<Answer>): Promise<Answer> => {
    const turn = ++asked.current;
    const answer = await request();
    if (turn > shown.current) { shown.current = turn; setView(answer); setFailed(null); }
    return answer;
  };
  const load = () => ask(() => api<SubagentGroupView>(`/api/subagent-groups/${id}`));
  const moved = `${phase}:${tasks.queued}:${tasks.running}:${tasks.completed}:${kept}`;
  useEffect(() => {
    let live = true;
    load().catch((failure: unknown) => {
      if (!live) return;
      const answer = failure instanceof ApiError ? failure : null;
      setFailed(answer?.status === 404 ? "gone" : answer?.body?.reason === "unreadable" ? "unreadable" : "failed");
    });
    return () => { live = false; };
  }, [id, moved, attempt]);
  return { view, failed, load, retry: () => { setFailed(null); setAttempt((one) => one + 1); },
    act: async (action: Action, body: object) => {
      const turn = asked.current + 1;
      const answer = await ask(() => api<SubagentGroupView & Partial<SubagentGroupFollowUpAnswer>>(`/api/subagent-groups/${id}/${action}`, { method: "POST", body: JSON.stringify(body) }));
      // The view that was asked for meanwhile can be older than what this one did.
      if (asked.current > turn) void load().catch(() => {});
      return answer;
    } };
}

/** The helper tasks that a bot proposed: the plan to approve, then each task while it runs, then a way to the results. */
export function HelperTasksCard({ threadId, message }: { threadId?: string; message: Message }) {
  const line = message.subagentGroup!;
  const { state, dispatch } = useStore();
  const { view, failed, load, retry, act } = useGroup(line);
  const [busy, setBusy] = useState(false);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  /** The tasks that words are on their way to. Security invariant: a Stop never waits for them. */
  const [writing, setWriting] = useState<ReadonlySet<string>>(new Set());
  const inFlight = useRef(false), wordsInFlight = useRef(new Set<string>());
  const card = useRef<HTMLElement>(null);
  const titleId = useId();

  const phase = view && ORDER[view.phase] >= ORDER[line.phase] ? view.phase : line.phase;
  const total = line.tasks.total;
  const done = view && view.phase === phase ? view.tasks.filter(({ status }) => status === "completed").length : line.tasks.completed;
  const proposed = phase === "proposed";
  // A forked chat keeps the line of the chat that it came from, where the group runs and its results go.
  const elsewhere = threadId !== undefined && view !== null && view.threadId !== threadId;
  const mayApprove = !elsewhere && proposed && view?.may.approve === true && !trouble?.final;
  const mayStop = !elsewhere && (proposed || phase === "running") && view?.may.stop === true;
  const settings = settingsPlaceTarget("helper-models");
  const modelsMatter = !elsewhere && view?.tasks.some(({ outcome }) => outcome === "model_not_allowed");
  const onCopy = (proposed || phase === "running") && view?.tasks.some(({ access }) => access === "write");

  /** Null when it did not work, which the card then says. */
  async function attempt(action: Action, body: { digest?: string; taskId?: string; text?: string; access?: string }): Promise<Awaited<ReturnType<typeof act>> | null> {
    setTrouble(null);
    try {
      return await act(action, body);
    } catch (failure) {
      setTrouble(troubleOf(failure, action, body.taskId));
      // What is shown is what a next approval covers.
      await load().catch(() => {});
      return null;
    }
  }
  async function press(action: Exclude<Action, "message" | "follow-up">, body: { digest?: string; taskId?: string }): Promise<void> {
    // A second click can come before the buttons are drawn as disabled.
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await attempt(action, body);
    } finally {
      inFlight.current = false;
      setBusy(false);
      // The pressed button can be gone now, and the keyboard would start again at the top of the page.
      requestAnimationFrame(() => { if (document.activeElement === document.body) card.current?.focus(); });
    }
  }

  async function write(taskId: string, mode: "message" | "followUp", text: string, access: SubagentGroupTaskView["access"]): Promise<WordsSent> {
    if (wordsInFlight.current.has(taskId)) return { ok: false };
    wordsInFlight.current.add(taskId);
    setWriting(new Set(wordsInFlight.current));
    try {
      const answer = await attempt(mode === "message" ? "message" : "follow-up", { taskId, text, ...(mode === "message" ? {} : { access }) });
      if (!answer) return { ok: false };
      return { ok: true, ...(answer.followUp ? { planLine: answer.followUp.messageId } : {}) };
    } finally {
      wordsInFlight.current.delete(taskId);
      setWriting(new Set(wordsInFlight.current));
    }
  }
  const wordsFor = ({ id, status, takesMessages }: SubagentGroupTaskView): TaskWords => ({
    mode: elsewhere ? null : status === "running" && view?.may.message && takesMessages ? "message" : status === "completed" && view?.may.followUp ? "followUp" : null,
    busy: writing.has(id),
    onSend: (mode, text, access) => write(id, mode, text, access),
    onShowPlan: (messageId) => { if (threadId) dispatch({ type: "focusMessage", threadId, messageId }); },
  });

  const headline = proposed
    ? view && !view.may.approve
      ? t(total === 1 ? "helperTasks.proposedOtherOne" : "helperTasks.proposedOther", { count: total })
      : t(total === 1 ? "helperTasks.proposedOne" : "helperTasks.proposed", { count: total })
    : phase === "withdrawn" ? t("helperTasks.withdrawn")
      : t(phase === "running" ? "helperTasks.progress" : "helperTasks.over", { done, total });

  return (
    <section ref={card} tabIndex={-1} aria-labelledby={titleId} aria-busy={busy || writing.size > 0} data-helper-tasks={phase}
      className="flex w-full max-w-[600px] flex-col gap-3 rounded-4xl border border-hairline/50 bg-panel p-4 text-[13px] leading-[18px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-focus">
      <div className="flex flex-col gap-1">
        <h3 id={titleId} className="text-[13px] font-semibold">{t("helperTasks.title")}</h3>
        <p role="status" className="tabular-nums text-ink-secondary">{headline}</p>
        {proposed && view && (
          <p className="text-[12px] leading-4 text-ink-tertiary">
            {t("helperTasks.limits", { parallel: view.limits.group, taskMinutes: minutes(view.limits.taskMs), groupMinutes: minutes(view.limits.groupMs) })}
          </p>
        )}
        {proposed && view && <p className="text-[12px] leading-4 text-ink-tertiary">{t("helperTasks.web")}</p>}
        {onCopy && <p className="text-[12px] leading-4 text-ink-secondary">{t("helperTasks.copy")}</p>}
        {elsewhere && <p className="text-[12px] leading-4 text-ink-secondary">{t("helperTasks.elsewhere")}</p>}
      </div>
      {view ? (
        <ul className="flex flex-col gap-3">
          {view.tasks.map((task) => (
            <TaskRow key={task.id} task={task} all={view.tasks} proposed={phase === "proposed" || phase === "withdrawn"} instances={knownInstances(state)} changed={trouble?.tasks?.has(task.id) === true}
              words={wordsFor(task)} takesNone={!elsewhere && view.may.message === true && task.takesMessages === false}
              onStop={phase === "running" && mayStop && !ended(task.status) ? () => { void press("stop", { taskId: task.id }); } : undefined} busy={busy}
              trouble={trouble?.files?.taskId === task.id ? trouble.files : undefined}
              onDecide={!elsewhere && phase === "done" && view.may.changes === true ? (action) => { void press(action, { taskId: task.id }); } : undefined} />
          ))}
        </ul>
      ) : failed === "gone" || failed === "unreadable" ? <p className="text-ink-secondary">{t(failed === "gone" ? "helperTasks.gone" : "helperTasks.error.unreadable")}</p>
        : failed ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-ink-secondary">
            <span>{t("helperTasks.loadFailed")}</span>
            <button type="button" className={BUTTON} onClick={retry}>{t("common.tryAgain")}</button>
          </div>
        ) : <p className="text-ink-tertiary">{t("helperTasks.loading")}</p>}
      {trouble?.text && <p role="alert" className="text-danger">{trouble.text}</p>}
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {mayApprove && <button type="button" disabled={busy} className={cn(BUTTON, "ui-button-primary")} onClick={() => { void press("approve", { digest: view.digest }); }}>{t("helperTasks.approve")}</button>}
        {mayStop && <button type="button" disabled={busy} className={BUTTON} onClick={() => { void press("stop", {}); }}>{t(proposed ? "helperTasks.withdraw" : "helperTasks.stopAll")}</button>}
        {!elsewhere && phase === "done" && line.reportId && threadId && (
          <button type="button" className={BUTTON} onClick={() => dispatch({ type: "focusMessage", threadId, messageId: line.reportId! })}>{t("helperTasks.report")}</button>
        )}
        {modelsMatter && settings && <button type="button" className={BUTTON} onClick={() => dispatch(settingsOpenAction(settings))}>{t("helperTasks.chooseModels")}</button>}
      </div>
    </section>
  );
}

function modelText({ selection }: SubagentGroupTaskView, instances: readonly InstanceInfo[]): string {
  const { instanceId, model, effort, variant } = selection;
  const instance = instances.find((one) => one.instanceId === instanceId);
  const name = `${instance ? engineDisplayName(instance) : instanceId} · ${modelLabel(instance, model)}${variantSuffix(instance, model, variant)}`;
  return effort ? `${name} · ${t("model.effort.summary", { level: t(`model.effort.${effort}` as LocaleKey) })}` : name;
}

/** A choice as the bot named it: its provider by id or by name, its model by id. */
function choiceText({ provider, model }: { provider?: string; model: string }, instances: readonly InstanceInfo[]): string {
  const instance = instances.find((one) => one.instanceId === provider);
  return provider === undefined ? model : `${instance ? engineDisplayName(instance) : provider} · ${modelLabel(instance, model)}`;
}

function Access({ task: { access, writes, approvalMode } }: { task: SubagentGroupTaskView }) {
  const row = "break-words text-[12px] leading-4 text-ink-secondary";
  if (access !== "write") return <p className={row}>{t(access === "read" ? "helperTasks.access.read" : "helperTasks.access.none")}</p>;
  return (
    <>
      {writes.includes(".") ? <p className={row}>{t("helperTasks.access.writeAll")}</p> : (
        <p className={row}>{t("helperTasks.access.write")} {writes.map((path, index) => <Fragment key={path}>{index > 0 && ", "}<bdi>{path}</bdi></Fragment>)}</p>
      )}
      <p className={row}>{t(`approvalMode.${approvalMode}.label` as LocaleKey)}</p>
    </>
  );
}

function whyText({ status, outcome, skippedFor, text }: SubagentGroupTaskView, title: (id: string) => string): string | null {
  if (status === "skipped") return t("helperTasks.why.skipped", { task: title(skippedFor ?? "") });
  if (status !== "failed") return null;
  if (outcome === "expired") return t("helperTasks.why.expired");
  if (outcome === "interrupted") return t("helperTasks.why.interrupted");
  return text ?? null;
}

type TaskWords = Pick<Parameters<typeof HelperTaskWords>[0], "mode" | "busy" | "onSend" | "onShowPlan">;

function TaskRow({ task, all, proposed, instances, changed, busy, onStop, words, takesNone, trouble, onDecide }: {
  task: SubagentGroupTaskView; all: readonly SubagentGroupTaskView[]; /** Nothing of it ran yet, so its row has no state. */ proposed: boolean;
  instances: readonly InstanceInfo[]; changed: boolean; busy: boolean; onStop?: () => void;
  words: TaskWords; /** The person could write to it, but its AI provider takes no message while it works. */ takesNone: boolean;
  trouble?: FilesTrouble; onDecide?: (action: "bring" | "discard") => void;
}) {
  const [open, setOpen] = useState(false);
  const textId = useId();
  const title = (id: string) => all.find((one) => one.id === id)?.title ?? id;
  const { label, Icon, look } = STATUS[task.status];
  const why = whyText(task, title);
  return (
    <li className="flex min-w-0 items-start gap-2" data-helper-task={task.id} data-status={proposed ? undefined : task.status}>
      {proposed ? <Circle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-tertiary" /> : <Icon size={14} aria-hidden="true" className={cn("mt-0.5 shrink-0", look)} />}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <bdi className="min-w-0 break-words font-medium">{task.title}</bdi>
          {!proposed && <span className="text-[12px] leading-4 text-ink-tertiary">{t(label)}</span>}
        </p>
        <p dir="auto" className="break-words text-[12px] leading-4 text-ink-secondary">{modelText(task, instances)}</p>
        <Access task={task} />
        {!ended(task.status) && task.after.length > 0 && <p dir="auto" className="break-words text-[12px] leading-4 text-ink-secondary">{t("helperTasks.after", { tasks: task.after.map(title).join(", ") })}</p>}
        {proposed && task.skipped.map(({ reason, ...choice }, index) => (
          <p key={index} dir="auto" className="break-words text-[12px] leading-4 text-ink-tertiary">
            {t("helperTasks.notUsed", { model: choiceText(choice, instances), reason: Object.hasOwn(REASON, reason) ? t(REASON[reason]!) : reason })}
          </p>
        ))}
        {task.earlier && <p className="break-words text-[12px] leading-4 text-ink-secondary">{t("helperTasks.earlier.note")}</p>}
        {why && <p dir="auto" className="break-words text-[12px] leading-4 text-ink-secondary">{why}</p>}
        {changed && <p className="text-[12px] leading-4 text-danger">{t("helperTasks.why.providerChanged")}</p>}
        <button type="button" aria-expanded={open} aria-controls={textId} aria-label={t("helperTasks.instructionsOf", { task: task.title })} onClick={() => setOpen((value) => !value)}
          className="flex w-fit items-center gap-1 rounded-md text-[12px] leading-4 text-ink-tertiary hover:text-ink-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus touch:min-h-10">
          {t("helperTasks.instructions")}
          <ChevronDown size={12} aria-hidden="true" className={cn("transition-transform", open && "rotate-180")} />
        </button>
        <div id={textId} hidden={!open}>
          {open && (
            <div tabIndex={0} className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 text-[13px] leading-[18px] text-ink">
              <p dir="auto">{task.instructions}</p>
              {task.earlier && <HelperTaskEarlier earlier={task.earlier} />}
            </div>
          )}
        </div>
        {task.messages && <HelperTaskMessages messages={task.messages} />}
        {takesNone && <p className="text-[12px] leading-4 text-ink-tertiary">{t("helperTasks.words.takesNone")}</p>}
        <HelperTaskWords task={task} {...words} />
        {task.changes && <HelperTaskChanges title={task.title} changes={task.changes} trouble={trouble} busy={busy} onDecide={onDecide} />}
      </div>
      {onStop && <button type="button" disabled={busy} aria-label={t("helperTasks.stopNamed", { task: task.title })} onClick={onStop} className="ui-button ui-button-sm shrink-0 touch:min-h-10">{t("helperTasks.stop")}</button>}
    </li>
  );
}
