import { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Check, CircleAlert, FlaskConical, Loader2, Lock, Plus, ShieldCheck, Undo2, Unlock } from "lucide-react";

import { suggestWorkflowRule, type WorkflowSimulation } from "../../../shared/workflow-rules";
import { WORKFLOW_STEP_OUTPUT_CHARS, type Workflow, type WorkflowGraph, type WorkflowProposal } from "../../../shared/workflows";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { stepById, stepTitle } from "@/lib/workflow-graph";
import { compareExample, MAX_EXAMPLES, outcome, ruleExamples, stepDescription, workflowChanges, type BotName, type Example } from "@/lib/workflow-review";
import { ApiError } from "@/state/api";
import type { Bot } from "@/state/store";
import { workflowApi, type WorkflowDraft } from "@/state/workflows";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { WorkflowRequest } from "./WorkflowRequest";

const FIELD = "w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 font-mono text-[12px] leading-5 text-ink";
const TOGGLE = "rounded-full px-3 py-1.5 text-[12px] text-ink-secondary hover:bg-raised aria-pressed:bg-inset aria-pressed:text-ink";

function Path({ graph, run, botName }: { graph: WorkflowGraph; run: WorkflowSimulation; botName: BotName }) {
  return (
    <ol aria-label={t("workflow.review.selectedPath")} className="flex flex-wrap gap-x-1.5 gap-y-1 text-[12px] leading-5 text-ink-secondary">
      {run.path.map((id, i) => {
        const step = stepById(graph, id);
        const answer = run.decisions[id];
        return step && (
          <li key={id} className="inline-flex min-w-0 items-center gap-1.5">
            {i > 0 && <ArrowRight size={14} aria-hidden className="shrink-0 rtl:rotate-180" />}
            <span className="truncate" dir="auto">{stepTitle(step, botName)}</span>
            {answer && <strong className="font-medium text-accent-text">{t(answer === "yes" ? "workflow.branch.yes" : "workflow.branch.no")}</strong>}
          </li>
        );
      })}
    </ol>
  );
}

function ChangeList({ draft, candidate, botName }: { draft: WorkflowDraft; candidate: WorkflowDraft; botName: BotName }) {
  const changes = useMemo(() => workflowChanges(draft, candidate, botName), [draft, candidate, botName]);
  if (!changes.length) return <p>{t("workflow.review.noChanges")}</p>;
  return (
    <dl className="max-h-60 divide-y divide-hairline/30 overflow-auto rounded-xl border border-hairline/40">
      {changes.map((item, i) => (
        <div key={i} className="space-y-1 px-3 py-2.5">
          <dt className="text-[12px] text-ink-secondary">{item.label}</dt>
          <dd className="flex flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere]">
            <span dir="auto" className="text-ink-secondary">{item.before ?? t("workflow.review.added")}</span>
            <ArrowRight size={14} aria-hidden className="shrink-0 text-ink-tertiary rtl:rotate-180" />
            <span dir="auto" className="font-medium">{item.after ?? t("workflow.review.removed")}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function WorkflowReview({ workflow, draft, proposal, botName, bots, unsaved, busy, loadFailed, onReload, onClose, onRequest }: {
  workflow: Workflow;
  draft: WorkflowDraft;
  proposal: WorkflowProposal | null;
  botName: BotName;
  bots: Bot[];
  unsaved: boolean;
  busy: boolean;
  loadFailed: boolean;
  onReload: () => void;
  onRequest: () => void;
  onClose: (done: boolean) => void;
}) {
  const suggested = proposal?.draft ?? draft;
  const [revision, setRevision] = useState<WorkflowDraft | null>(null);
  const candidate = revision ?? suggested;
  const [samples, setSamples] = useState<Example[]>(() => {
    const examples = proposal?.samples.length ? proposal.samples : ruleExamples(suggested);
    return examples.map((input) => ({ input, pinned: false }));
  });
  const [index, setIndex] = useState(0);
  const [filter, setFilter] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  const [staged, setStaged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [issue, setIssue] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const stale = Boolean(proposal && workflow.updatedAt !== proposal.baseUpdatedAt);
  const rows = useMemo(() => samples.map((sample) => compareExample(draft, candidate, sample)), [draft, candidate, samples]);
  const row = rows[index]!;
  const changed = rows.filter((item) => item.changed).length;
  const partial = rows.some(({ saved, proposed }) => proposed.blockedAt !== undefined || (draft.steps.length && saved.blockedAt !== undefined));
  const conflict = rows.findIndex((item) => item.conflict);
  const locked = useMemo(() => samples.filter((sample) => sample.pinned).map((sample) => sample.input), [samples]);
  const fix = useMemo(() => conflict < 0 ? null : suggestWorkflowRule(draft, candidate, locked), [conflict, draft, candidate, locked]);
  const adjustment = fix?.steps.find((step) => {
    const previous = stepById(candidate, step.id);
    return step.kind === "rule" && previous?.kind === "rule" && previous.value !== step.value;
  });
  const active = showOriginal ? draft : candidate;
  const trace = showOriginal ? row.saved : row.proposed;
  const selected = selectedId && stepById(active, selectedId);
  const pending = busy || saving;
  const preview = candidate.steps.length > 0 && !stale;
  const disabled = !preview || unsaved || loadFailed || pending || conflict >= 0;
  const update = (sample: Example) => {
    setSamples((current) => current.map((item, i) => i === index ? sample : item));
    setStaged(false);
  };
  const finish = async (publish: boolean) => {
    if (!proposal || pending || (publish && (disabled || !staged))) return;
    setSaving(true);
    setIssue("");
    try {
      if (publish) {
        await workflowApi.save(workflow.id, { ...candidate, ifUpdatedAt: proposal.baseUpdatedAt, proposalCreatedAt: proposal.createdAt });
      } else {
        await workflowApi.dismissProposal(workflow.id, proposal.createdAt);
      }
      onClose(true);
    } catch (error) {
      setIssue(error instanceof ApiError && error.status === 409 ? t("workflow.problem.changed")
        : error instanceof ApiError && error.status === 403 ? t("workflow.error.notAllowed") : t("workflow.save.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col text-[13px] leading-[18px] text-ink" aria-busy={pending} data-workflow-review>
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-hairline/40 px-4 py-2">
        <button type="button" className="ui-button" disabled={saving} onClick={() => onClose(false)}>
          <ArrowLeft size={16} aria-hidden className="rtl:rotate-180" />{t("workflow.run.edit")}
        </button>
        <h2 dir="auto" className="min-w-0 flex-1 truncate text-[15px] font-semibold">{candidate.name}</h2>
        {pending && <Loader2 size={16} aria-hidden className="animate-spin text-ink-secondary motion-reduce:animate-none" />}
        {proposal && preview && (
          <div className="flex rounded-full border border-hairline/40 p-0.5">
            <button type="button" aria-pressed={showOriginal} className={TOGGLE} onClick={() => setShowOriginal(true)}>{t("workflow.review.current")}</button>
            <button type="button" aria-pressed={!showOriginal} className={TOGGLE} onClick={() => setShowOriginal(false)}>{t("workflow.review.proposed")}</button>
          </div>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row">
        {preview && <div className="flex min-w-0 shrink-0 flex-col lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
          <div className="hidden min-h-64 grow flex-col sm:flex">
            <WorkflowCanvas key={showOriginal ? "current" : "proposed"} graph={active} label={t("workflow.region")} botName={botName}
              trace={trace} previousTrace={proposal && !showOriginal ? row.saved : undefined} selectedId={selectedId} onSelect={setSelectedId} />
          </div>
          <div className="space-y-2 border-b border-hairline/40 bg-app px-4 py-3" aria-live="polite">
            <Path graph={active} run={trace} botName={botName} />
            {selected && <p dir="auto" className="max-h-24 overflow-auto whitespace-pre-wrap break-words">{stepDescription(selected, botName)}</p>}
            <p dir="auto" className="max-h-24 overflow-auto whitespace-pre-wrap break-words font-medium">{outcome(trace, active, botName)}</p>
          </div>
          <section className="shrink-0 space-y-2 p-4 lg:max-h-[42%] lg:overflow-y-auto">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-[15px] font-semibold">
                <FlaskConical size={16} aria-hidden />{t(proposal ? "workflow.review.impact" : "workflow.review.samples")}
              </h3>
              {proposal && <button type="button" className={TOGGLE} aria-pressed={filter}
                onClick={() => { if (!filter && changed > 0) setIndex(rows.findIndex((item) => item.changed)); setFilter(!filter); }}>{t("workflow.review.changesOnly")}</button>}
            </div>
            {proposal && (
              <>
                <p role="status" className="text-ink-secondary">{t(partial ? "workflow.review.partial" : "workflow.review.changed", { count: changed, total: rows.length })}</p>
                <div className="hidden gap-2 px-3 text-[12px] font-medium text-ink-secondary sm:flex">
                  <span className="basis-1/3">{t("workflow.review.samples")}</span>
                  <span className="flex-1">{t("workflow.review.current")}</span>
                  <span aria-hidden className="w-[14px]" />
                  <span className="flex-1">{t("workflow.review.proposed")}</span>
                </div>
              </>
            )}
            {filter && !changed && !partial && <p className="text-ink-secondary">{t("workflow.review.noChanges")}</p>}
            {rows.map((sample, i) => {
              if (filter && !sample.changed) return null;
              return (
                <button key={i} type="button" data-workflow-sample={i} aria-pressed={i === index}
                  onClick={() => { setIndex(i); setSelectedId(null); }}
                  className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-transparent px-3 py-2 text-start hover:bg-raised aria-pressed:border-accent/50 aria-pressed:bg-accent/5">
                  <span className="flex min-w-0 basis-full items-center gap-1 text-ink-secondary sm:basis-1/3">
                    {sample.pinned && <Lock size={14} aria-label={t("workflow.review.pinned")} className="shrink-0" />}
                    <span dir="auto" className="truncate font-mono text-[12px]">{sample.input || t("workflow.review.empty")}</span>
                  </span>
                  {proposal && <span dir="auto" className="min-w-0 flex-1 truncate text-ink-secondary">{outcome(sample.saved, draft, botName)}</span>}
                  {proposal && <ArrowRight size={14} aria-hidden className="shrink-0 text-ink-tertiary rtl:rotate-180" />}
                  <span dir="auto" className={cn("min-w-0 flex-1 truncate", sample.changed && "font-medium text-accent-text", sample.conflict && "text-danger")}>
                    {outcome(sample.proposed, candidate, botName)}
                  </span>
                  {sample.conflict && <CircleAlert size={14} className="text-danger" aria-label={t("workflow.review.conflict")} />}
                </button>
              );
            })}
          </section>
        </div>}
        <aside className={cn("flex w-full shrink-0 flex-col gap-4 bg-app p-4 lg:overflow-y-auto", preview
          ? "border-t border-hairline/40 lg:w-80 lg:border-s lg:border-t-0 xl:w-96"
          : "mx-auto my-auto max-w-lg")}>
          <h3 className="text-[15px] font-semibold">{t(proposal ? "workflow.review.proposed" : "workflow.review.try")}</h3>
          {!proposal && !preview && <p className="text-ink-secondary">{t("workflow.problem.noStartOrRule")}</p>}
          {(stale || loadFailed || issue) && (
            <div role="alert" className="space-y-2">
              <p className="text-danger">{issue || t(loadFailed ? "workflow.loadFailed" : "workflow.problem.changed")}</p>
              <button type="button" className="ui-button" disabled={pending} onClick={() => { setIssue(""); onReload(); }}>{t("workflow.reload")}</button>
            </div>
          )}
          {proposal && (
            <div className="space-y-3">
              {preview && <ChangeList draft={draft} candidate={candidate} botName={botName} />}
              {!stale && unsaved && <p role="alert" className="text-warning">{t("workflow.review.unsaved")}</p>}
              {preview && conflict >= 0 && (
                <div role="alert" className="space-y-2 rounded-xl border border-danger/50 p-3">
                  <button type="button" className="flex items-center gap-2 font-medium text-danger" onClick={() => setIndex(conflict)}>
                    <CircleAlert size={16} aria-hidden />{t("workflow.review.conflictAt", { n: conflict + 1 })}
                  </button>
                  {fix && adjustment && <button type="button" className="ui-button" onClick={() => {
                    setRevision({ ...candidate, ...fix }); setFilter(false); setIndex(conflict); setShowOriginal(false);
                  }}>{t("workflow.review.adjust", { rule: stepTitle(adjustment, botName) })}</button>}
                </div>
              )}
              {staged && preview && <p role="status" className="text-ink-secondary">{t("workflow.review.staged")}</p>}
              <div className="flex flex-wrap gap-2">
                {staged && preview ? (
                  <>
                    <button type="button" className="ui-button ui-button-primary" disabled={disabled} onClick={() => void finish(true)}>
                      <Check size={16} aria-hidden />{t("workflow.review.publish")}
                    </button>
                    <button type="button" className="ui-button" disabled={pending} onClick={() => setStaged(false)}>
                      <Undo2 size={16} aria-hidden />{t("common.undo")}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="ui-button ui-button-primary" disabled={disabled} onClick={() => { setShowOriginal(false); setStaged(true); }}>
                      <Check size={16} aria-hidden />{t("workflow.review.apply")}
                    </button>
                    <button type="button" className="ui-button" disabled={pending} onClick={() => void finish(false)}>{t("workflow.review.discard")}</button>
                  </>
                )}
              </div>
            </div>
          )}
          {preview && <div className="space-y-2">
            <label className="flex items-center justify-between font-medium" htmlFor="workflow-review-input">
              {t("workflow.review.sample", { n: index + 1, count: samples.length })}
            </label>
            <textarea id="workflow-review-input" dir="auto" rows={3} maxLength={WORKFLOW_STEP_OUTPUT_CHARS} className={FIELD}
              value={row.input} readOnly={row.pinned || saving} onChange={(event) => { setFilter(false); update({ ...row, input: event.target.value }); }} />
            <div className="flex flex-wrap gap-2">
              {proposal && row.saved.blockedAt === undefined && (
                <button type="button" aria-pressed={row.pinned} className="ui-button" disabled={saving}
                  onClick={() => update({ ...row, pinned: !row.pinned })}>
                  {row.pinned ? <Unlock size={14} aria-hidden /> : <Lock size={14} aria-hidden />}
                  {t(row.pinned ? "workflow.review.release" : "workflow.review.lock")}
                </button>
              )}
              {samples.length < MAX_EXAMPLES && <button type="button" className="ui-button" disabled={saving} onClick={() => {
                setSamples([...samples, { input: "", pinned: false }]); setIndex(samples.length); setFilter(false); setStaged(false);
              }}><Plus size={14} aria-hidden />{t("workflow.review.add")}</button>}
            </div>
          </div>}
          {preview && <div className="space-y-1 text-[12px] leading-4 text-ink-secondary">
            <p className="flex items-start gap-2"><ShieldCheck size={14} aria-hidden className="shrink-0 text-success" />{t("workflow.review.safe")}</p>
            <p>{trace.modelSteps ? t("workflow.review.ai", { count: trace.modelSteps }) : t("workflow.review.deterministic")}</p>
          </div>}
          {!stale && <WorkflowRequest bots={bots} workflowId={workflow.id} graph={candidate} disabled={pending || unsaved || loadFailed} onRequest={onRequest} />}
        </aside>
      </div>
    </div>
  );
}
