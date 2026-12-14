import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { parseSkillMd } from "../../shared/skill-md.ts";
import type { WorkshopAction, WorkshopView, WorkshopEvaluation } from "../../shared/skill-workshop.ts";
import { skillAuthoringEnabled, skillReviewEnabled, type AppConfig } from "../config.ts";
import type { DirectApply } from "../direct-apply.ts";
import type { createSkillsLibraryHost } from "../host/skills-library.ts";
import { redactSecretsInText } from "../redact.ts";
import { LEARN_SOURCE_PREFIX, learnSource } from "../skill-learn.ts";
import { readLibrarySkillFile, readSkillLibraryIndex } from "../skill-library.ts";
import type { ReviewChange, ReviewSkill } from "../skill-review.ts";
import { skillReferencesSha256 } from "../skill-storage.ts";
import { prepareLearnedSkillMd, SHARED_REVISION_CHARS } from "../skill-share.ts";
import {
  listSkills, orphanSkillFolder, readSkillFile, readSkillReferences, removeSkill, setSkillEnabled,
  stageSkillWrite, type StagedSkillWrite,
} from "../skills.ts";
import type { BotRecord, Store } from "../store.ts";
import { createBook, digest, publicDraft, type Book, type Pending, type Proposal } from "./book.ts";
import { evaluate } from "./evaluation.ts";
import { createLedger, type Snapshot } from "./ledger.ts";
import { compact, merge } from "./maintenance.ts";

interface WorkshopDeps {
  cfg: AppConfig;
  store: Store;
  root: string;
  library: ReturnType<typeof createSkillsLibraryHost>;
  direct(botId: string, threadId: string): DirectApply | null;
  busy(botId: string): boolean;
  schedules(): unknown;
  applyOwn(bot: BotRecord, thread: string, staged: StagedSkillWrite, direct: DirectApply, privateOnly: boolean): { error: string } | { result: unknown };
}

const conflict = "The skill or its audience changed. Review the latest version.";
const denied = "This conversation cannot change the skill.";
const lockError = "Unlock this skill before changing it.";
const version = (s?: Snapshot) => s ? digest(JSON.stringify([s.sha256, s.references, s.enabled, s.shared])) : "";
type Failure = { error: string };
type Result = { ok: true; draft?: boolean } | Failure;

export function createWorkshop(deps: WorkshopDeps) {
  const { cfg, store, library } = deps;
  const books = createBook(join(deps.root, "proposals"));
  const ledger = createLedger(deps.root);
  function liveSource(bot: BotRecord, threadId: string): boolean {
    const owner = store.bot(bot.id);
    if (!owner) return false;
    if (owner.tasks ? store.taskByThread(owner.id, threadId) : owner.threadId === threadId) return true;
    const group = store.groupByThread(threadId);
    if (!group?.memberIds.includes(owner.id)) return false;
    return group.dm ? group.threadId === threadId : Boolean(store.groupTaskByThread(group.id, threadId));
  }

  function pendingCall(book: Book, bot: BotRecord, name: string, sha256: string) {
    return book.calls.find((call) => call.name === name && call.sha256 === sha256 && !call.rated
      && liveSource(bot, call.threadId) && deps.direct(bot.id, call.threadId));
  }

  const project = (botId: string, threadId: string) => {
    const id = store.taskByThread(botId, threadId)?.projectId;
    return id ? store.project(botId, id) : undefined;
  };
  const sharedWith = (name: string) => store.bots.filter((b) => b.assignedSkills?.includes(name));
  function locked(botId: string, name: string) {
    return ledger.locked(botId, name) || (library.editable(botId, name)
      && sharedWith(name).some((other) => ledger.locked(other.id, name)));
  }

  function snapshots(botId: string): Snapshot[] {
    const own = listSkills(botId);
    const result: Snapshot[] = [];
    for (const item of own) {
      if (!item.editable || !item.source.startsWith(LEARN_SOURCE_PREFIX)) continue;
      const skillMd = readSkillFile(botId, item.name);
      const references = readSkillReferences(botId, item.name);
      if (skillMd && references) result.push({ name: item.name, sha256: item.sha256, enabled: item.enabled, shared: false, skillMd, references });
    }
    for (const name of store.bot(botId)?.assignedSkills ?? []) {
      if (!library.editable(botId, name)) continue;
      const skillMd = readLibrarySkillFile(name);
      if (skillMd) result.push({ name, sha256: digest(skillMd), shared: true, enabled: true, skillMd, references: [] });
    }
    return result;
  }

  function entries(botId: string, skills: Snapshot[]) {
    const jobs = JSON.stringify(deps.schedules())?.toLowerCase();
    const protectedNames = skills.filter((s) => !jobs || jobs.includes(s.name.toLowerCase())).map((s) => s.name);
    return ledger.entries(botId, skills, new Set(protectedNames));
  }

  function reviewSkills(botId: string, threadId?: string): ReviewSkill[] {
    const book = books.read(botId);
    const used = (s: ReviewSkill) => book.calls.some((c) => c.name === s.name && c.sha256 === s.sha256 && c.threadId === threadId);
    const skills: ReviewSkill[] = library.reviewSkills(botId, listSkills(botId).map((s) => ({
      name: s.name, description: s.description, editable: s.editable, enabled: s.enabled, sha256: s.sha256,
      ...(s.editable ? { body: readSkillFile(botId, s.name) } : {}),
    })));
    const bot = store.bot(botId);
    if (bot) {
      const own = new Set(skills.map((s) => s.name));
      for (const skill of library.listBotSkills(bot, threadId)) {
        if (!own.has(skill.name)) skills.push({ name: skill.name, description: skill.description, sha256: skill.sha256, enabled: skill.enabled, editable: false });
      }
    }
    const id = threadId && project(botId, threadId)?.id;
    for (const row of book.projects) {
      if (row.projectId !== id) continue;
      const parsed = parseSkillMd(row.skillMd);
      if ("error" in parsed) continue;
      const i = skills.findIndex((s) => s.name === row.name);
      if (i >= 0) skills.splice(i, 1);
      skills.push({ name: row.name, sha256: digest(row.skillMd), enabled: true, editable: true, description: parsed.description, body: row.skillMd });
    }
    const names = new Set(ledger.lockedNames(botId));
    for (const bot of store.bots) {
      if (bot.id === botId || !bot.assignedSkills?.length) continue;
      const locks = ledger.lockedNames(bot.id);
      for (const name of bot.assignedSkills) if (locks.has(name) && library.editable(botId, name)) names.add(name);
    }
    return skills.map((s) => ({ ...s, editable: s.editable && s.enabled && !names.has(s.name), used: used(s) }));
  }

  function projectText(botId: string, threadId?: string) {
    const id = threadId && project(botId, threadId)?.id;
    if (!id || !threadId || !deps.direct(botId, threadId)) return "";
    const rules = books.read(botId).projects.filter((row) => row.projectId === id);
    return rules.length ? "\n\nLearned instructions for this project only:\n" + rules.map((r) => r.skillMd).join("\n\n") : "";
  }

  function recordCalls(botId: string, threadId: string, names: readonly string[], event?: string) {
    if (!names.length || !skillReviewEnabled(cfg)) return;
    const bot = store.bot(botId);
    if (!bot || !liveSource(bot, threadId)) return;
    const book = books.read(botId);
    for (const item of snapshots(botId)) {
      if (!item.enabled || !names.includes(item.name)) continue;
      const id = event ? digest(JSON.stringify([threadId, event, item.name])) : randomUUID();
      if (book.calls.some((call) => call.id === id)) continue;
      if (!ledger.record(botId, item.name, item.sha256, "call", id)) continue;
      book.calls = [{ name: item.name, threadId, sha256: item.sha256, id, rated: false },
        ...book.calls.filter((c) => c.name !== item.name || c.threadId !== threadId).map((c) => c.name === item.name ? { ...c, rated: true } : c)].slice(0, 128);
    }
    books.save(botId, book);
  }

  function audience(bot: BotRecord, threadId: string, team: boolean, name: string) {
    const bots = team ? sharedWith(name) : [bot];
    const identities = bots.map((b) => [b.id, b.name, b.visibility, b.section]).sort();
    return {
      recipients: bots.map((b) => b.name).sort(),
      audience: digest(JSON.stringify([identities, library.sourceAudience(bot, threadId)])),
    };
  }

  function unavailable(bot: BotRecord, threadId: string, name: string, automatic: boolean) {
    return (automatic && ledger.archived(bot.id, name)) || Boolean(orphanSkillFolder(bot.id, name))
      || library.listBotSkills(bot, threadId).some((s) => s.name === name);
  }

  function proposal(bot: BotRecord, threadId: string, change: ReviewChange, automatic: boolean, files?: Snapshot["references"]): Proposal | Failure {
    if (!liveSource(bot, threadId) || !deps.direct(bot.id, threadId)) return { error: denied };
    const parsed = prepareLearnedSkillMd(change.skillMd);
    if ("error" in parsed) return parsed;
    if (parsed.name !== change.name) return { error: conflict };
    const current = snapshots(bot.id).find((s) => s.name === change.name);
    const room = project(bot.id, threadId);
    const local = automatic && room ? books.read(bot.id).projects.find((s) => s.name === change.name && s.projectId === room.id) : undefined;
    const scoped = automatic && (local || cfg.features?.skillReviewScope === "project" || change.scope === "project");
    if (scoped && !room) return { error: "Select a project to learn a project rule." };
    if (locked(bot.id, change.name)) return { error: lockError };
    if (automatic && current && !current.enabled) return { error: denied };
    if (change.action === "create" && unavailable(bot, threadId, change.name, automatic)) return { error: conflict };
    const before = local?.skillMd ?? current?.skillMd ?? "";
    if (change.action === "update" ? !before || digest(before) !== change.baseSha256 : Boolean(before)) return { error: conflict };
    const team = !scoped && current?.shared === true;
    if (team && (!library.editable(bot.id, change.name) || readSkillLibraryIndex()[change.name]?.everyBot)) return { error: denied };
    return {
      threadId, name: change.name, before, after: parsed.content, reason: redactSecretsInText(change.gist).slice(0, 300) || parsed.description,
      scope: scoped ? "project" : team ? "team" : "bot", projectId: room?.id, project: scoped ? room?.name : undefined,
      automatic, evidenceId: change.evidenceId, evidenceReplyId: change.evidenceReplyId, warnings: parsed.warnings, base: local ? digest(local.skillMd) : version(current),
      ...audience(bot, threadId, team, change.name),
      ...(files ? { files, references: files.map((file) => file.path) } : {}),
    };
  }

  function write(bot: BotRecord, item: Proposal): Result {
    const direct = deps.direct(bot.id, item.threadId);
    if (!direct || !skillAuthoringEnabled(cfg)) return { error: denied };
    const current = snapshots(bot.id).find((s) => s.name === item.name);
    if (locked(bot.id, item.name)) return { error: lockError };
    if (!item.before && unavailable(bot, item.threadId, item.name, item.automatic)) return { error: conflict };
    if (item.automatic && current && !current.enabled) return { error: denied };
    if (item.scope === "project") {
      if (!item.projectId || project(bot.id, item.threadId)?.id !== item.projectId) return { error: conflict };
      const book = books.read(bot.id);
      const prior = book.projects.find((s) => s.name === item.name && s.projectId === item.projectId);
      if ((prior ? digest(prior.skillMd) : version(current)) !== item.base) return { error: conflict };
      const rest = book.projects.filter((s) => s !== prior);
      const size = rest.filter((s) => s.projectId === item.projectId).reduce((n, row) => n + row.skillMd.length, item.after.length);
      if (size > 30000) return { error: "Shorten the project rules first." };
      book.projects = [...rest, { id: randomUUID(), name: item.name, projectId: item.projectId, skillMd: item.after }];
      books.save(bot.id, book);
      return { ok: true };
    }
    if (version(current) !== item.base) return { error: conflict };
    if (current?.shared) {
      if (item.scope !== "team" || !library.editable(bot.id, item.name)) return { error: denied };
      ledger.snapshot(bot.id, current, false);
      const result = library.applyReviewUpdate(bot, item.threadId, {
        name: item.name, skillMd: item.after, baseSha256: current.sha256, gist: item.reason,
      }, direct);
      return result.ok ? { ok: true } : { error: result.error };
    }
    if (item.scope === "team") return { error: conflict };
    const staged = stageSkillWrite(bot.id, {
      action: current ? "update" : "create", targetName: current?.name, gist: item.reason,
      source: learnSource(item.automatic ? "automatic review of this conversation" : "skill workshop"),
      files: [{ path: "SKILL.md", content: item.after }, ...item.files ?? []],
      keepReferences: !item.files,
    });
    if ("error" in staged) return staged;
    const result = deps.applyOwn(bot, item.threadId, staged, direct, true);
    if ("error" in result) return result;
    ledger.clearArchive(bot.id, item.name);
    const receipt = store.messagesFor(item.threadId).findLast((m) => m.card?.skillRequest?.stagedId === staged.id)?.card?.skillRequest;
    const book = books.read(bot.id);
    const revision = { name: item.name, sha256: staged.sha256 };
    const origin = receipt ? { ...revision, threadId: item.threadId, requestId: receipt.requestId, audience: item.audience } : revision;
    book.origins = [origin, ...book.origins.filter((o) => o.name !== item.name)];
    books.save(bot.id, book);
    return { ok: true };
  }

  function offer(botId: string, threadId: string, change: ReviewChange, automatic = true): Result {
    const bot = store.bot(botId);
    if (!bot || (automatic && !skillReviewEnabled(cfg))) return { error: denied };
    const item = proposal(bot, threadId, change, automatic);
    if ("error" in item) return item;
    if (books.read(botId).rejected.includes(books.fingerprint(item))) return { error: "You declined this change." };
    if (!automatic || item.before || item.scope !== "bot" || cfg.features?.skillReviewSuggest || item.warnings.length) {
      return books.offer(botId, item);
    }
    return write(bot, item);
  }

  function canApprove(bot: BotRecord, draft: Pending, skills: Snapshot[]) {
    if (!skillAuthoringEnabled(cfg) || !deps.direct(bot.id, draft.threadId) || locked(bot.id, draft.name)) return false;
    if (!draft.before && unavailable(bot, draft.threadId, draft.name, draft.automatic)) return false;
    if (draft.automatic && (!skillReviewEnabled(cfg) || (cfg.features?.skillReviewScope === "project" && draft.scope !== "project"))) return false;
    if (draft.scope === "team" && (readSkillLibraryIndex()[draft.name]?.everyBot || !draft.tested || !library.editable(bot.id, draft.name))) return false;
    if (draft.projectId !== project(bot.id, draft.threadId)?.id) return false;
    if (draft.evidenceId && !store.activePath(draft.threadId).some((msg) => msg.id === draft.evidenceId && msg.role === "user")) return false;
    if (draft.evidenceReplyId && !store.activePath(draft.threadId).some((msg) => msg.id === draft.evidenceReplyId && msg.role === "bot")) return false;
    if (draft.audience !== audience(bot, draft.threadId, draft.scope === "team", draft.name).audience) return false;
    if (draft.other && (version(skills.find((s) => s.name === draft.other?.name)) !== draft.other.base || locked(bot.id, draft.other.name))) return false;
    const current = skills.find((s) => s.name === draft.name);
    const local = draft.scope === "project" && books.read(bot.id).projects.find((s) => s.projectId === draft.projectId && s.name === draft.name);
    return draft.base === (local ? digest(local.skillMd) : version(current));
  }

  function view(bot: BotRecord): WorkshopView {
    const book = books.read(bot.id);
    const skills = snapshots(bot.id);
    return {
      drafts: book.drafts.filter((draft) => liveSource(bot, draft.threadId)).map((draft) => ({
        ...publicDraft(draft), tested: draft.tested === true, canApprove: canApprove(bot, draft, skills),
      })),
      projects: book.projects.flatMap((row) => {
        const room = store.project(bot.id, row.projectId);
        return room ? [{ id: row.id, name: row.name, project: room.name, skillMd: row.skillMd }] : [];
      }),
      skills: entries(bot.id, skills).map((s) => ({
        ...s, revision: s.archived ? undefined : version(skills.find((row) => row.name === s.name)),
        canRate: !s.archived && Boolean(pendingCall(book, bot, s.name, s.sha256)),
      })),
    };
  }

  function shareRefusal(botId: string, name: string, threadId?: string): string | undefined {
    if (locked(botId, name)) return lockError;
    const bot = store.bot(botId);
    if (!bot) return denied;
    const current = snapshots(botId).find((s) => s.name === name && !s.shared);
    if (!current) return;
    const origin = books.read(botId).origins.find((o) => o.name === name && o.sha256 === current.sha256);
    if (!origin) return;
    if (!("threadId" in origin) || !liveSource(bot, origin.threadId)) return denied;
    if (!threadId || origin.threadId !== threadId) return "Share this revision from the Skills review panel.";
    if (!deps.direct(bot.id, threadId) || origin.audience !== audience(bot, threadId, false, name).audience) return conflict;
    const entry = entries(botId, [current])[0];
    if (!entry?.passed || entry.failed) return "Confirm a successful use of this version first.";
  }

  function promote(bot: BotRecord, current: Snapshot): Result {
    if (current.shared || library.mode() === "off" || !current.enabled || locked(bot.id, current.name)) return { error: denied };
    const origin = books.read(bot.id).origins.find((o) => o.name === current.name && o.sha256 === current.sha256);
    if (!origin || !("threadId" in origin) || !liveSource(bot, origin.threadId)) return { error: conflict };
    if (!deps.direct(bot.id, origin.threadId) || origin.audience !== audience(bot, origin.threadId, false, current.name).audience) return { error: conflict };
    const result = library.shareFromReceipt(origin.threadId, origin.requestId);
    return result.ok ? { ok: true } : { error: result.error };
  }

  function act(bot: BotRecord, action: WorkshopAction): WorkshopView | WorkshopEvaluation | Failure {
    const id = bot.id;
    const book = books.read(id);
    const draft = "id" in action ? book.drafts.find((d) => d.id === action.id) : undefined;
    if (draft && !liveSource(bot, draft.threadId)) return { error: conflict };
    if (action.action === "reject") {
      books.settle(id, action.id, true);
      return view(bot);
    }
    if (deps.busy(id)) return { error: "Wait until this bot finishes its turn." };
    if (action.action === "removeProject") {
      const row = book.projects.find((r) => r.id === action.id);
      if (!row || locked(id, row.name)) return { error: conflict };
      book.projects = book.projects.filter((r) => r !== row);
      books.save(id, book);
      return view(bot);
    }
    const skills = snapshots(id);
    if ("id" in action) {
      if (!draft) return { error: conflict };
      if (action.action === "evaluate") {
        const result = evaluate(action.cases);
        draft.tested = result.improved;
        books.save(id, book);
        return result;
      }
      if (!canApprove(bot, draft, skills)) return { error: conflict };
      const result = write(bot, draft);
      if ("error" in result) return result;
      books.settle(id, draft.id, false);
      return view(bot);
    }
    const { name, sha256 } = action;
    const entry = entries(id, skills).find((s) => s.name === name);
    if (!entry || entry.sha256 !== sha256) return { error: conflict };
    const current = skills.find((s) => s.name === name);
    if (action.action === "lock" || action.action === "pin") {
      ledger.setFlag(id, name, action.action === "lock" ? "locked" : "pinned", action.value);
      return view(bot);
    }
    if (action.action === "outcome") {
      const call = pendingCall(book, bot, name, sha256);
      if (!current || !call) return { error: conflict };
      ledger.record(id, name, sha256, action.passed ? "passed" : "failed", call.id);
      call.rated = true;
      books.save(id, book);
      if (action.passed && !current.shared && library.mode() === "auto" && !entry.failed && !locked(id, name)
          && book.origins.some((o) => o.name === name && o.sha256 === sha256 && "threadId" in o && liveSource(bot, o.threadId))) {
        const result = promote(bot, current);
        if ("error" in result) return result;
      }
      return view(bot);
    }
    if (locked(id, name) || !skillAuthoringEnabled(cfg)) return { error: denied };
    if ((action.action === "restore" || action.action === "archive") && current
        && (action.revision || current.references.length) && action.revision !== version(current)) return { error: conflict };
    if (action.action === "restore") {
      const old = ledger.get(id, name, action.versionId);
      if (!old || old.shared !== Boolean(current?.shared) || (!current && !entry.archived)) return { error: conflict };
      const item = proposal(bot, bot.threadId, {
        action: current ? "update" : "create", name, gist: "Restore a saved revision.", skillMd: old.skillMd, baseSha256: current?.sha256,
      }, false, old.shared ? undefined : old.references);
      if ("error" in item) return item;
      const result = old.shared ? books.offer(id, item) : write(bot, item);
      if ("error" in result) return result;
      if (!current && !old.enabled) {
        const disabled = setSkillEnabled(id, name, false);
        if ("error" in disabled) return disabled;
      }
      return view(bot);
    }
    if (!current || current.shared) return { error: conflict };
    if (action.action === "share") {
      if (!entry.passed || entry.failed) return { error: "Confirm a successful use of this version first." };
      const result = promote(bot, current);
      return "error" in result ? result : view(bot);
    }
    if (action.action === "archive") {
      if (entry.pinned || entry.findings.includes("scheduled")) return { error: denied };
      ledger.snapshot(id, current, true);
      const result = removeSkill(id, name, { sha256: current.sha256, referencesSha256: skillReferencesSha256(current.references) });
      if ("error" in result) {
        if (listSkills(id).some((skill) => skill.name === name)) ledger.clearArchive(id, name);
        return result;
      }
      return view(bot);
    }
    const other = action.action === "merge" ? skills.find((s) => s.name === action.other) : undefined;
    if (action.action === "merge" && (!other?.enabled || other.shared || locked(id, other.name))) return { error: conflict };
    const result = other ? merge(current, other) : compact(current);
    if ("error" in result) return result;
    const item = proposal(bot, bot.threadId, {
      action: "update", name, skillMd: result.skillMd, baseSha256: sha256,
      gist: other ? "Include guidance from " + other.name + ". Keep both skills." : "Move detailed guidance into references.",
    }, false, result.references);
    if ("error" in item) return item;
    if (other) item.other = { name: other.name, base: version(other) };
    const offered = books.offer(id, item);
    return "error" in offered ? offered : view(bot);
  }

  function remember(botId: string, name: string) {
    const skill = snapshots(botId).find((s) => s.name === name);
    if (skill) ledger.snapshot(botId, skill, false);
  }

  function suggestShared(bot: BotRecord, threadId: string, name: string, skillMd: string, gist: unknown, revision: unknown): [number, Record<string, unknown>] {
    const sha = library.sharedSha(bot.id, name);
    if (!sha || typeof revision !== "string" || revision.length < SHARED_REVISION_CHARS || !sha.startsWith(revision)) {
      return [422, { state: "failed", error: "Read the skill and send its latest base_revision." }];
    }
    const result = offer(bot.id, threadId, { action: "update", name, skillMd, gist: typeof gist === "string" ? gist : "", baseSha256: sha }, false);
    return "error" in result ? [422, { state: "failed", error: result.error }]
      : [201, { state: "pending", name, action: "update", summary: "Review this change in Skills before it reaches the team." }];
  }

  return {
    act, view, offer, locked, remember, shareRefusal, projectText, recordCalls, reviewSkills, suggestShared,
    currentSha: (botId: string, name: string, threadId?: string) => reviewSkills(botId, threadId).find((s) => s.name === name && s.editable)?.sha256 ?? null,
    dropThread(threadId: string) {
      for (const bot of store.bots) books.dropThread(bot.id, threadId);
    },
    dropBot(botId: string) {
      books.dropBot(botId);
      ledger.dropBot(botId);
    },
  };
}
