import { ChevronDown } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { shareLearnedSkillsMode, skillAuthoringEnabled } from "@/lib/feature-flags";
import { activeLocale, t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStore } from "@/state/store";
import { lineDiff } from "../../../shared/line-diff";
import type { SkillDraft, SkillUsage, WorkshopAction, WorkshopEntry, WorkshopEvaluation, WorkshopView } from "../../../shared/skill-workshop";
import { useBotEditor } from "./BotEditorContext";
import { SampleComparison } from "./SampleComparison";

type Run = (action?: WorkshopAction) => Promise<WorkshopEvaluation | undefined>;

const button = "ui-button ui-button-md touch:min-h-10";
const preview = "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-2 font-mono text-[12px] leading-4 text-ink";

function Disclosure({ title, children, onOpen }: { title: string; children: ReactNode; onOpen?: () => void }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="min-w-0">
      <button type="button" aria-expanded={open} aria-controls={id} className="flex min-h-8 w-full items-center gap-2 text-start font-medium text-ink touch:min-h-10"
        onClick={() => { if (!open) onOpen?.(); setOpen(!open); }}>
        <span className="min-w-0 flex-1 truncate" title={title} dir="auto">{title}</span>
        <ChevronDown size={14} aria-hidden="true" className={open ? "rotate-180" : undefined} />
      </button>
      <div id={id} hidden={!open}>{open && <div className="space-y-2 pb-2">{children}</div>}</div>
    </div>
  );
}

function date(at: number) {
  return new Date(at).toLocaleString(activeLocale(), { dateStyle: "short", timeStyle: "short" });
}

function Draft({ draft, run, authoring }: { draft: SkillDraft; run: Run; authoring: boolean }) {
  const [comparison, setComparison] = useState<WorkshopEvaluation>();
  const team = draft.scope === "team";
  const scope = team ? t("skills.learning.team") : draft.scope === "project" ? t("skills.learning.project") : t("usage.history.byBot");
  return (
    <Disclosure title={t("skills.learning.draft", { name: draft.name })}>
      <p dir="auto">{draft.reason}</p>
      <p>{[date(draft.at), scope, draft.project].filter(Boolean).join(" · ")}</p>
      {draft.recipients.length > 0 && <p>{t("skills.learning.recipients", { names: draft.recipients.join(", ") })}</p>}
      {draft.warnings.map((warning, index) => <p className="text-warning" key={index} dir="auto">{warning}</p>)}
      <pre tabIndex={0} aria-label={t("skills.fullSkill", { name: draft.name })} dir="auto" className={preview}>
        {lineDiff(draft.before, draft.after).join("\n")}
      </pre>
      {draft.references?.map((file, index) => <pre tabIndex={0} key={index} dir="auto" className={preview}>{file}</pre>)}
      {team && !comparison && <p>{t(draft.tested ? "skills.learning.improved" : "skills.learning.teamCheck")}</p>}
      <Disclosure title={t("skills.learning.compare")}>
        <SampleComparison onChange={setComparison} evaluate={(cases) => run({ action: "evaluate", id: draft.id, cases })} />
      </Disclosure>
      {comparison && (
        <div role="status" className="tabular-nums">
          <p>{t("skills.learning.score", { before: comparison.baselinePassed, after: comparison.candidatePassed, total: comparison.total })}</p>
          <p>{t(comparison.improved ? "skills.learning.improved" : "skills.learning.noGain")}</p>
          {comparison.regressions.length > 0 && <p>{t("skills.learning.regressions", { names: comparison.regressions.join(", ") })}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={!authoring || !draft.canApprove || (team && !draft.tested)}
          onClick={() => void run({ action: "approve", id: draft.id })}>{t("skills.learning.approve")}</button>
        <button type="button" className={button} onClick={() => void run({ action: "reject", id: draft.id })}>{t("skills.learning.reject")}</button>
      </div>
    </Disclosure>
  );
}

function ArchiveAction({ name, sha256, revision, unknown, run }: {
  name: string; sha256: string; revision?: string; unknown: boolean; run: Run;
}) {
  const [confirm, setConfirm] = useState(false);
  const archive = () => void run({ name, sha256, revision, action: "archive" });
  if (!confirm) return <button type="button" className={button}
    onClick={() => unknown ? setConfirm(true) : archive()}>{t("task.archive")}</button>;
  return (
    <div className="flex flex-wrap gap-2">
      <p role="status" className="w-full">{t("skills.learning.archiveUnknown", { name })}</p>
      <button type="button" className={button} onClick={() => setConfirm(false)}>{t("common.cancel")}</button>
      <button type="button" className={button} onClick={archive}>{t("task.archive")}</button>
    </div>
  );
}

function UsageStats({ usage }: { usage: SkillUsage }) {
  const { calls, passed, failed, lastUsed } = usage;
  return <>
    <p className="tabular-nums">{t("skills.learning.stats", { calls, passed, failed })}</p>
    {lastUsed !== undefined && <p>{t("skills.learning.last", { date: date(lastUsed) })}</p>}
  </>;
}

function SkillControls({ skill, run, sharing, authoring }: {
  skill: WorkshopEntry; run: Run; sharing: ReturnType<typeof shareLearnedSkillsMode>; authoring: boolean;
}) {
  const { name, sha256, locked, pinned, shared, archived, findings, history } = skill;
  const target = { name, sha256 };
  const editable = authoring && !shared && !archived && !locked && !pinned;
  const maintenance = editable && !findings.includes("scheduled");
  const title = archived ? t("skills.learning.archived", { name }) : shared ? t("skills.learning.shared", { name }) : name;
  return (
    <Disclosure title={title}>
      <UsageStats usage={skill} />
      {!archived && <>
        {skill.canRate && skill.lastUsed && <div className="flex flex-wrap items-center gap-2">
          {sharing === "auto" && !shared && !locked && !skill.failed && <p>{t("skills.learning.autoShare")}</p>}
          <button type="button" className={button} onClick={() => void run({ ...target, action: "outcome", passed: true })}>{t("skills.learning.passed")}</button>
          <button type="button" className={button} onClick={() => void run({ ...target, action: "outcome", passed: false })}>{t("skills.learning.failed")}</button>
        </div>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} onClick={() => void run({ ...target, action: "lock", value: !locked })}>
            {t(locked ? "skills.learning.unlock" : "skills.learning.lock")}
          </button>
          <button type="button" className={button} onClick={() => void run({ ...target, action: "pin", value: !pinned })}>
            {t(pinned ? "sidebar.bot.unpin" : "sidebar.bot.pin")}
          </button>
          {sharing !== "off" && editable && skill.passed > 0 && !skill.failed && <button type="button" className={button}
            onClick={() => void run({ ...target, action: "share" })}>{t("files.share.confirm")}</button>}
        </div>
        {findings.length > 0 && <p>{findings.map((finding) => t(`skills.learning.${finding}`)).join(" · ")}</p>}
        <div className="flex flex-wrap gap-2">
          {maintenance && findings.includes("oversized") && <button type="button" className={button}
            onClick={() => void run({ ...target, action: "compact" })}>{t("skills.learning.compact")}</button>}
          {maintenance && skill.related?.map((other) => <button type="button" className={button} key={other}
            onClick={() => void run({ ...target, action: "merge", other })}>{t("skills.learning.merge", { name: other })}</button>)}
          {maintenance && <ArchiveAction key={skill.revision ?? sha256} revision={skill.revision} {...target} run={run} unknown={findings.includes("unknown")} />}
        </div>
      </>}
      {(skill.legacyUsage || history.length > 0) && <Disclosure title={t("botPanel.page.history")}>
        {skill.legacyUsage && <div className="space-y-2 pt-1"><p>{t("skills.learning.legacy")}</p><UsageStats usage={skill.legacyUsage} /></div>}
        {history.map((version) => <div key={version.id} className="flex flex-wrap items-center justify-between gap-2">
          <span className="tabular-nums">{date(version.at)} · <code>{version.sha256.slice(0, 8)}</code></span>
          {authoring && !locked && <button type="button" className={button}
            onClick={() => void run({ ...target, action: "restore", revision: skill.revision, versionId: version.id })}>{t("sidebar.archived.restore")}</button>}
        </div>)}
      </Disclosure>}
    </Disclosure>
  );
}

export function SkillWorkshop({ botId, onChanged }: { botId: string; onChanged: () => void }) {
  const { request, draft } = useBotEditor();
  const allowed = useOwnerOrAdmin();
  const { state } = useStore();
  const [view, setView] = useState<WorkshopView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  if (draft || !allowed) return null;
  const path = `/api/bots/${encodeURIComponent(botId)}/skill-workshop`;
  const authoring = skillAuthoringEnabled(state.config);
  const sharing = shareLearnedSkillsMode(state.config);
  const run: Run = async (action) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await request<WorkshopView | WorkshopEvaluation>(path, action ? { method: "POST", body: JSON.stringify(action) } : {});
      if ("candidatePassed" in response) {
        setView(await request<WorkshopView>(path));
        return response;
      }
      setView(response);
      if (action) onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t(action ? "skills.error.update" : "skills.error.loadLearned"));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="min-w-0 break-words px-3 py-2 text-[13px] leading-[18px] text-ink-secondary">
      <Disclosure title={t("skills.learning.title")} onOpen={() => void run()}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button type="button" className={button} disabled={busy} onClick={() => void run()}>{t("activity.refresh")}</button>
          {busy && <span role="status">{t("skills.loading")}</span>}
        </div>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {view && <fieldset disabled={busy} className="min-w-0 divide-y divide-hairline">
          {!view.drafts.length && !view.skills.length && !view.projects.length && <p>{t("skills.learning.empty")}</p>}
          {view.drafts.map((item) => <Draft key={item.id} draft={item} run={run} authoring={authoring} />)}
          {view.projects.map((item) => <Disclosure key={item.id} title={t("skills.learning.inProject", { name: item.name })}>
            <p dir="auto">{item.project}</p>
            <pre tabIndex={0} dir="auto" className={preview}>{item.skillMd}</pre>
            <button type="button" className={button} onClick={() => void run({ action: "removeProject", id: item.id })}>{t("people.remove")}</button>
          </Disclosure>)}
          {view.skills.map((skill) => <SkillControls key={skill.name} skill={skill} run={run} sharing={sharing} authoring={authoring} />)}
        </fieldset>}
      </Disclosure>
    </section>
  );
}
