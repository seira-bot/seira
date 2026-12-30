import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

import type { AppConfig } from "./config.ts";
import type { SkillsLibraryHostDeps } from "./host/skills-library.ts";
import type { BotRecord, Message, Store } from "./store.ts";

// Config and skill storage resolve the data directory when their modules load.
const root = mkdtempSync(join(tmpdir(), "seira-workshop-team-"));
vi.stubEnv("SEIRA_DATA_DIR", root);
vi.resetModules();
const { DATA_DIR } = await import("./config.ts");
if (DATA_DIR !== root) throw new Error("The test requires an isolated data directory.");
const { flushDecisionLog } = await import("./decision-log.ts");
const { createSkillsLibraryHost } = await import("./host/skills-library.ts");
const { learnSource } = await import("./skill-learn.ts");
const { installLibrarySkill, readLibrarySkillFile } = await import("./skill-library.ts");
const { createWorkshop } = await import("./skill-workshop/host.ts");
const { previousSkillVersion } = await import("./skill-request-card.ts");
const { skillExport } = await import("./skill-export.ts");
const { createBook } = await import("./skill-workshop/book.ts");
const {
  applySkillWriteWithReceipt, applyStagedSkillWrite, installSkill, listStagedSkillWrites, readManifest,
  readSkillFile, readSkillReferences, setSkillEnabled, skillDirectory, stageSkillWrite, undoSkillWrite,
} = await import("./skills.ts");

afterAll(async () => {
  await flushDecisionLog(root);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const report = (name: string, limit: number) =>
  "---\nname: " + name + "\ndescription: Report decisions from weekly notes.\n---\n\n" +
  "## Procedure\nKeep every decision.\nUse at most " + limit + " bullets.\n";

function team(mode: "ask" | "auto") {
  const bot = (name: string) => ({
    id: randomUUID(), threadId: randomUUID(), name, section: "News", assignedSkills: [], modelSelection: { instanceId: "test" },
  } as unknown as BotRecord);
  const author = bot("Reporter");
  const editor = bot("Editor");
  const bots = [author, editor];
  const messages: Message[] = [];
  const task: { projectId?: string } = {};
  const find = (id: string) => bots.find((b) => b.id === id);
  const store = {
    bots, bot: find, botByThread: (id: string) => bots.find((b) => b.threadId === id),
    groupByThread: () => undefined, taskByThread: () => task,
    project: (_bot: string, id: string) => ({ id, name: "Project" }),
    patchBot: (id: string, patch: Partial<BotRecord>) => Object.assign(find(id)!, patch),
    messagesFor: () => messages, activePath: () => messages,
    patchMessage: (_thread: string, id: string, patch: Partial<Message>) =>
      Object.assign(messages.find((m) => m.id === id)!, patch),
  } as unknown as Store;
  const cfg = { features: {
    skillAuthoring: true, skillReview: true, skillReviewScope: "bot", skillReviewSuggest: false,
    skillsLibrary: true, shareLearnedSkills: mode,
  } } as AppConfig;
  const appendSkillRequestCard: SkillsLibraryHostDeps["appendSkillRequestCard"] = ({ botId, threadId, staged, shared, previous }) => {
    const requestId = randomUUID();
    messages.push({
      id: randomUUID(), role: "bot", kind: "options", at: Date.now(),
      card: {
        title: "Skill", subtitle: staged.gist, options: [], requestId, autoApplied: true, answered: "allow",
        skillRequest: {
          version: 1, requestId, botId, threadId, stagedId: staged.id, action: staged.action, name: staged.name,
          source: staged.source, gist: staged.gist, sha256: staged.sha256, warnings: staged.warnings, createdAt: Date.now(), shared, previous,
        },
      },
    });
    return { requestId, summary: staged.gist };
  };
  const library = createSkillsLibraryHost({ store, cfg, appendSkillRequestCard });
  const restart = () => {
    const workshop = createWorkshop({
      store, cfg, library, root: join(root, "skill-workshop"), direct: () => "level", busy: () => false, schedules: () => [],
      applyOwn(owner, threadId, staged, _direct, privateOnly) {
        expect(privateOnly).toBe(true);
        const previous = previousSkillVersion(owner.id, staged);
        return applySkillWriteWithReceipt(owner.id, staged, () => {
          appendSkillRequestCard({ botId: owner.id, threadId, staged, applied: true, previous });
        });
      },
    });
    library.observeSkills(workshop);
    return workshop;
  };
  return { author, editor, library, restart, workshop: restart(), task, messages, appendSkillRequestCard };
}

function sharedDraft(name: string) {
  const fixture = team("ask");
  const { author, editor, library, workshop } = fixture;
  const before = report(name, 8);
  const after = report(name, 5);
  const installed = installLibrarySkill({ name, instructions: before, source: learnSource("conversation"), reviewState: "approved" });
  if ("error" in installed) throw new Error(installed.error);
  author.assignedSkills = [name];
  editor.assignedSkills = [name];
  const base = installed.sha256.slice(0, 12);
  const update = library.harnessUpdate(author, author.threadId, name, after, "Use five bullets.", base, "level");
  expect(update).toMatchObject([201, { state: "pending" }]);
  const draft = workshop.view(author).drafts[0]!;
  expect(draft).toMatchObject({ before, after, recipients: ["Editor", "Reporter"], scope: "team", tested: false, canApprove: false });
  const compare = (candidate = "Decision A, decision B, five bullets.") => workshop.act(author, {
    action: "evaluate", id: draft.id,
    cases: [
      { input: "Summarize the votes.", shouldTrigger: true, required: ["decision A", "decision B", "five bullets"],
        baseline: "Decision A, decision B, eight bullets.", candidate },
      { input: "Define a vote.", shouldTrigger: false, required: [], baseline: "", candidate: "" },
    ],
  });
  return { ...fixture, before, after, compare, approve: { action: "approve" as const, id: draft.id } };
}

it("keeps an Ask update private until a comparison preserves all decisions and the owner approves", () => {
  const name = "weekly-decisions";
  const { author, editor, workshop, library, restart, before, after, approve, compare } = sharedDraft(name);
  expect(workshop.act(author, approve)).toHaveProperty("error");
  expect(compare("Decision A, five bullets.")).toMatchObject({ improved: false, regressions: ["case-1"] });
  expect(workshop.act(author, approve)).toHaveProperty("error");
  expect(compare()).toMatchObject({ improved: true, candidatePassed: 2, baselinePassed: 1 });
  expect(library.readBotSkillFile(editor, name)).toBe(before);
  const resumed = restart();
  expect(resumed.view(author).drafts[0]).toMatchObject({ tested: true, canApprove: true });
  expect(resumed.act(author, approve)).toMatchObject({ drafts: [] });
  expect(library.readBotSkillFile(editor, name)).toBe(after);
  expect(resumed.act(author, approve)).toHaveProperty("error");
});

it("refuses a tested update after the team changes, even if the recipient names stay the same", () => {
  const name = "meeting-decisions";
  const { author, editor, compare, approve, restart, before } = sharedDraft(name);
  expect(compare()).toMatchObject({ improved: true });
  editor.section = "Finance";
  const resumed = restart();
  expect(resumed.view(author).drafts[0]?.canApprove).toBe(false);
  expect(resumed.act(author, approve)).toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBe(before);
});

function privateSkill(name: string, mode: "ask" | "auto") {
  const fixture = team(mode);
  const { author, workshop, library } = fixture;
  expect(workshop.offer(author.id, author.threadId, {
    action: "create", name, skillMd: report(name, 5), gist: "Use five bullets.",
  })).toMatchObject({ ok: true });
  const entry = () => workshop.view(author).skills.find((s) => s.name === name)!;
  const { sha256 } = entry();
  const call = (sendId: string) => {
    const text = "/" + name;
    library.prepareSkillCommand(author, author.threadId, text, undefined, [{ sendId, text }], true).delivered(sendId);
  };
  const outcome = (passed: boolean) => workshop.act(author, { action: "outcome", name, sha256, passed });
  const share = () => workshop.act(author, { action: "share", name, sha256 });
  return { ...fixture, entry, call, outcome, share };
}

/** The audience as v0.1.242 stored it: who the skill is for and who can read the conversation it comes from. */
const audienceBefore = (bots: BotRecord[], source: unknown) =>
  createHash("sha256").update(JSON.stringify([bots.map((bot) => [bot.id, bot.name, bot.visibility, bot.section]).sort(), source])).digest("hex");

/** A skill whose receipt was written by v0.1.242: it names no revision, and not who made it. */
function learnedBefore(name: string, mode: "ask" | "auto") {
  const fixture = privateSkill(name, mode), { author, library, restart } = fixture;
  const books = createBook(join(root, "skill-workshop", "proposals")), book = books.read(author.id);
  book.origins = book.origins.map((origin) => "threadId" in origin ? {
    name, sha256: origin.sha256, threadId: origin.threadId, requestId: origin.requestId, audience: audienceBefore([author], library.sourceAudience(author, origin.threadId)),
  } : origin);
  books.save(author.id, book);
  restart();
  return fixture;
}

it.each(["ask", "auto"] as const)("shares a skill learned on v0.1.242 after one confirmed use on this version (%s)", (mode) => {
  const name = `learned-before-${mode}`;
  const { editor, call, outcome, share } = learnedBefore(name, mode);
  expect(share()).toMatchObject({ error: "Confirm a successful use of this version first." });
  call("after-the-update");
  expect(outcome(true)).not.toHaveProperty("error");
  if (mode === "ask") expect(share()).not.toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBe(report(name, 5));
  expect(editor.assignedSkills).toContain(name);
});

it("does not share a skill learned on v0.1.242 once other people can read its conversation", () => {
  const name = "learned-before-for-admins";
  const { author, call, outcome, share } = learnedBefore(name, "auto");
  author.visibility = "admins";
  call("after-the-change");
  expect(outcome(true)).not.toHaveProperty("error");
  expect(share()).toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBeNull();
});

it("still approves a suggestion that has waited since v0.1.242", () => {
  const name = "waiting-decisions";
  const { author, editor, library, compare, approve, restart, after } = sharedDraft(name);
  const books = createBook(join(root, "skill-workshop", "proposals")), book = books.read(author.id);
  book.drafts[0]!.audience = audienceBefore([author, editor], library.sourceAudience(author, author.threadId));
  books.save(author.id, book);
  const resumed = restart();
  expect(compare()).toMatchObject({ improved: true });
  expect(resumed.act(author, approve)).not.toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBe(after);
});

it("keeps old Workshop counts in history without letting old calls authorize a rating or promotion", () => {
  const name = "historical-summary";
  const { author, entry, restart, call, outcome, share } = privateSkill(name, "ask");
  const { id, threadId } = author;
  const { sha256 } = entry();
  const directory = join(root, "skill-workshop");
  const books = createBook(join(directory, "proposals"));
  const book = books.read(id);
  book.calls.push({ name, threadId, sha256, id: "earlier-use", rated: false });
  books.save(id, book);
  const legacyUsage = { calls: 7, passed: 3, failed: 1, lastUsed: 1700000000000 };
  const file = join(directory, `skill-ledger-${createHash("sha256").update(id).digest("hex")}.json`);
  writeFileSync(file, JSON.stringify({
    format: 1, rows: [{
      name, locked: false, pinned: false, history: [],
      usage: [{ sha256, ...legacyUsage, recent: ["a".repeat(64)] }],
    }],
  }));
  const resumed = restart();
  const historical = resumed.view(author).skills[0];
  expect(historical).toMatchObject({ calls: 0, passed: 0, failed: 0, canRate: false, legacyUsage });
  expect(historical?.legacyUsage).not.toHaveProperty("recent");
  expect(outcome(true)).toHaveProperty("error");
  expect(share()).toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBeNull();
  call("observed");
  expect(outcome(true)).not.toHaveProperty("error");
  expect(restart().view(author).skills[0]).toMatchObject({ calls: 1, passed: 1, failed: 0, canRate: false, legacyUsage });
  expect(share()).not.toHaveProperty("error");
});

it("leaves a preview or abandoned dispatch unrated and projects an accepted retry only once after restart", () => {
  const name = "dispatch-report";
  const { author, workshop, library, restart, entry, outcome } = privateSkill(name, "ask");
  const { id, threadId } = author;
  library.prepareSkillCommand(author, threadId, "/" + name, undefined, [], true);
  const calls = workshop.prepareCalls(id, threadId, [name]);
  expect(entry()).toMatchObject({ calls: 0, canRate: false });
  expect(outcome(true)).toHaveProperty("error");
  const books = createBook(join(root, "skill-workshop", "proposals"));
  const before = books.read(id);
  restart().recordCalls(id, threadId, calls, "accepted");
  // Simulate a restart after the usage commit but before the rating was saved.
  books.save(id, before);
  const recovered = restart();
  recovered.recordCalls(id, threadId, calls, "accepted");
  expect(entry()).toMatchObject({ calls: 1, canRate: true });
  expect(outcome(false)).not.toHaveProperty("error");
  for (let i = 0; i < 129; i++) recovered.recordCalls(id, threadId, calls, `later-${i}`);
  expect(outcome(true)).not.toHaveProperty("error");
  restart().recordCalls(id, threadId, calls, "accepted");
  expect(entry()).toMatchObject({ calls: 130, passed: 1, failed: 1, canRate: false });
});

it.each(["project", "audience", "recipient"])("refuses a rating after the reviewed %s changes", (field) => {
  const { author, editor, task, entry, outcome, call } = privateSkill("call-" + field, "auto");
  call("before-change");
  expect(entry().canRate).toBe(true);
  if (field === "project") task.projectId = randomUUID();
  if (field === "audience") author.visibility = "admins";
  if (field === "recipient") editor.section = "Other";
  expect(entry().canRate).toBe(false);
  expect(outcome(true)).toHaveProperty("error");
  expect(readLibrarySkillFile("call-" + field)).toBeNull();
});

it("requires a successful call and an explicit share in Ask mode", () => {
  const name = "vote-summary";
  const { editor, entry, call, outcome, share } = privateSkill(name, "ask");
  expect(outcome(true)).toHaveProperty("error");
  call("turn-one");
  call("turn-one");
  expect(entry()).toMatchObject({ calls: 1, passed: 0, canRate: true });
  expect(share()).toHaveProperty("error");
  expect(outcome(true)).not.toHaveProperty("error");
  expect(outcome(true)).toHaveProperty("error");
  expect(entry()).toMatchObject({ passed: 1, shared: false, canRate: false });
  expect(readLibrarySkillFile(name)).toBeNull();
  expect(share()).not.toHaveProperty("error");
  expect(editor.assignedSkills).toContain(name);
  expect(readLibrarySkillFile(name)).toBe(report(name, 5));
});

it("hides ratings and prevents sharing until the source conversation returns", () => {
  const name = "restored-vote-summary";
  const { author, editor, entry, call, outcome, share, library, restart } = privateSkill(name, "ask");
  call("before-trash");
  const source = author.threadId;
  author.threadId = randomUUID();
  const resumed = restart();
  expect(entry().canRate).toBe(false);
  expect(outcome(true)).toHaveProperty("error");
  expect(resumed.shareRefusal(author.id, name, source)).toBeDefined();
  expect(library.shareFromBot(author.id, name)).toHaveProperty("error");
  author.threadId = source;
  expect(entry().canRate).toBe(true);
  expect(share()).toHaveProperty("error");
  expect(outcome(true)).not.toHaveProperty("error");
  expect(share()).not.toHaveProperty("error");
  expect(editor.assignedSkills).toContain(name);
});

it("rates the live call even if the first unrated call has no live source", () => {
  const { author, call, entry, outcome } = privateSkill("available-vote-summary", "ask");
  call("live-call");
  const books = createBook(join(root, "skill-workshop", "proposals"));
  const book = books.read(author.id);
  const stale = { ...book.calls[0]!, id: randomUUID(), threadId: randomUUID() };
  book.calls.unshift(stale);
  books.save(author.id, book);
  expect(entry().canRate).toBe(true);
  expect(outcome(true)).not.toHaveProperty("error");
  expect(books.read(author.id).calls).toMatchObject([stale, { threadId: author.threadId, rated: true }]);
  expect(entry().canRate).toBe(false);
});

it("hides a draft until restore and removes it on permanent deletion", () => {
  const { author, workshop, approve, compare, restart } = sharedDraft("restored-team-notes");
  const source = author.threadId;
  author.threadId = randomUUID();
  expect(workshop.view(author).drafts).toEqual([]);
  expect(compare()).toHaveProperty("error");
  expect(workshop.act(author, { action: "reject", id: approve.id })).toHaveProperty("error");
  author.threadId = source;
  expect(restart().view(author).drafts[0]?.id).toBe(approve.id);
  workshop.dropThread(source);
  expect(restart().view(author).drafts).toEqual([]);
});

it("retains only the revision guard after the source is gone, including after a restart", () => {
  const name = "deleted-vote-summary";
  const { author, editor, entry, call, outcome, share, library, workshop, restart } = privateSkill(name, "ask");
  call("before-removal");
  expect(outcome(true)).not.toHaveProperty("error");
  const source = author.threadId;
  const sha256 = entry().sha256;
  workshop.dropThread(source);
  workshop.dropThread(source);
  const book = createBook(join(root, "skill-workshop", "proposals")).read(author.id);
  expect(book.origins).toEqual([{ name, sha256 }]);
  expect(book.calls).toEqual([]);
  expect(restart().shareRefusal(author.id, name, source)).toBeDefined();
  expect(share()).toHaveProperty("error");
  expect(library.shareFromBot(author.id, name)).toHaveProperty("error");
  expect(editor.assignedSkills).not.toContain(name);
  expect(readLibrarySkillFile(name)).toBeNull();
});

it("shares automatically only after confirmation of the call", () => {
  const name = "vote-report";
  const { editor, call, outcome } = privateSkill(name, "auto");
  call("turn-two");
  expect(readLibrarySkillFile(name)).toBeNull();
  expect(outcome(true)).not.toHaveProperty("error");
  expect(editor.assignedSkills).toContain(name);
  expect(readLibrarySkillFile(name)).toBe(report(name, 5));
});

it("keeps a failed revision private after a later success", () => {
  const name = "vote-record";
  const { call, outcome, share, entry } = privateSkill(name, "auto");
  call("turn-three");
  expect(outcome(false)).not.toHaveProperty("error");
  call("turn-four");
  expect(outcome(true)).not.toHaveProperty("error");
  expect(entry()).toMatchObject({ calls: 2, passed: 1, failed: 1, shared: false });
  expect(share()).toHaveProperty("error");
  expect(readLibrarySkillFile(name)).toBeNull();
});

function existingSkill(name: string, imported = false) {
  const fixture = team("auto");
  const { author, workshop } = fixture;
  const references = [
    { path: "references/decisions.md", content: "Keep every decision.  \r\nList each owner.\r\n" },
    { path: "references/examples.md", content: "Résumé\n\n- Keputusan rapat: lanjut.\n" },
  ];
  const files = [{ path: "SKILL.md", content: report(name, 8) }, ...references];
  function save(action: "create" | "update", content: typeof files) {
    const staged = stageSkillWrite(author.id, {
      action, targetName: action === "update" ? name : undefined, files: content, source: learnSource("manual edit"),
    });
    if ("error" in staged) throw new Error(staged.error);
    expect(applyStagedSkillWrite(author.id, staged.id, {
      expectedSha256: staged.sha256, expectedReferencesSha256: staged.referencesSha256,
    })).toMatchObject({ enabled: true });
  }
  if (imported) {
    expect(installSkill(author.id, "local-import", files)).toMatchObject({ name });
    expect(setSkillEnabled(author.id, name, true)).toMatchObject({ enabled: true });
  } else {
    save("create", files);
  }
  function capture() {
    const manifest = readManifest(author.id)[name]!;
    const directory = skillDirectory(author.id, name, manifest);
    if (!directory) throw new Error("Missing skill directory.");
    const main = readFileSync(join(directory, "SKILL.md"));
    expect(createHash("sha256").update(main).digest("hex")).toBe(manifest.sha256);
    const side = join(directory, "references");
    const references = readdirSync(side).sort().map((path) => ({ path, bytes: readFileSync(join(side, path)) }));
    return { manifest, main, references };
  }
  const original = capture();
  expect(original.main).toEqual(Buffer.from(report(name, 8)));
  expect(original.references.map((file) => file.bytes)).toEqual(references.map((file) => Buffer.from(file.content)));
  const offer = (action: "create" | "update") => workshop.offer(author.id, author.threadId, {
    action, name, skillMd: report(name, 5), gist: "Use five bullets.",
    ...(action === "update" ? { baseSha256: original.manifest.sha256 } : {}),
  });
  function propose() {
    expect(offer("update")).toMatchObject({ ok: true, draft: true });
    const [draft] = workshop.view(author).drafts;
    expect(draft).toMatchObject({ name, before: report(name, 8), after: report(name, 5), scope: "bot" });
    expect(capture()).toEqual(original);
    expect(listStagedSkillWrites(author.id)).toEqual([]);
    return draft!.id;
  }
  const edit = (path: string, content: string) =>
    save("update", files.map((file) => file.path === path ? { path, content } : file));
  return { ...fixture, name, capture, original, offer, propose, edit };
}

it("binds delivery, rating, and review evidence to the selected references even when the main file did not change", () => {
  const { author, name, workshop, original, edit, restart } = existingSkill("review-references");
  const { id, threadId } = author;
  const calls = workshop.prepareCalls(id, threadId, [name]);
  workshop.recordCalls(id, threadId, calls, "before");
  expect(workshop.view(author).skills[0]).toMatchObject({ calls: 1, canRate: true });
  expect(workshop.reviewSkills(id, threadId).find((s) => s.name === name)?.used).toBe(true);
  edit("references/decisions.md", "A revised example.");
  const resumed = restart();
  resumed.recordCalls(id, threadId, calls, "accepted-after-edit");
  const sha256 = original.manifest.sha256;
  expect(resumed.view(author).skills[0]).toMatchObject({ sha256, calls: 0, canRate: false });
  expect(resumed.reviewSkills(id, threadId).find((s) => s.name === name)?.used).toBe(false);
  expect(resumed.act(author, { action: "outcome", name, sha256, passed: true })).toHaveProperty("error");
  resumed.recordCalls(id, threadId, resumed.prepareCalls(id, threadId, [name]), "accepted-after-edit");
  expect(resumed.view(author).skills[0]).toMatchObject({ calls: 0, canRate: false });
  resumed.recordCalls(id, threadId, resumed.prepareCalls(id, threadId, [name]), "new-selection");
  resumed.recordCalls(id, threadId, calls, "late-old-selection");
  expect(resumed.view(author).skills[0]).toMatchObject({ calls: 1, canRate: true });
  expect(resumed.act(author, { action: "outcome", name, sha256, passed: true })).not.toHaveProperty("error");
});

function manualUpdate(mode: "ask" | "auto", scenario: "reversible" | "references" | "duplicate") {
  const name = `undo-${mode}-${scenario}`;
  const fixture = team(mode);
  const { author, editor, library, appendSkillRequestCard } = fixture;
  const { id, threadId } = author;
  const source = learnSource("conversation");
  const before = report(name, 8), after = report(name, 5);
  const references = scenario === "references" ? [{ path: "references/guide.md", content: "Décision.  \r\n" }] : [];
  const first = stageSkillWrite(id, { action: "create", files: [{ path: "SKILL.md", content: before }, ...references], source });
  if ("error" in first) throw new Error(first.error);
  expect(applyStagedSkillWrite(id, first.id, {
    expectedSha256: first.sha256, expectedReferencesSha256: first.referencesSha256,
  })).toMatchObject({ enabled: true });
  if (scenario === "duplicate") {
    expect(installLibrarySkill({ name, instructions: after, source, reviewState: "approved" })).toMatchObject({ name });
    editor.assignedSkills = [name];
  }
  const staged = stageSkillWrite(id, {
    action: "update", targetName: name, files: [{ path: "SKILL.md", content: after }], keepReferences: false, source,
  });
  if ("error" in staged) throw new Error(staged.error);
  const previous = previousSkillVersion(id, staged)!;
  const applied = applySkillWriteWithReceipt(id, staged, () => {
    appendSkillRequestCard({ botId: id, threadId, staged, previous, applied: true });
  });
  if ("error" in applied) throw new Error(applied.error);
  library.afterOwnApply(id, threadId, staged, applied);
  const rate = () => {
    const { workshop } = fixture;
    workshop.recordCalls(id, threadId, workshop.prepareCalls(id, threadId, [name]), "accepted");
    return workshop.act(author, { action: "outcome", name, sha256: staged.sha256, passed: true });
  };
  return { ...fixture, name, id, threadId, before, after, references, previous, staged, rate };
}

it.each(["ask", "auto"] as const)("keeps a reversible manual update shareable in %s mode", (mode) => {
  const { name, author, editor, library, messages, id, threadId, before, after, rate } = manualUpdate(mode, "reversible");
  expect(readLibrarySkillFile(name)).toBeNull();
  if (mode === "auto") expect(rate()).not.toHaveProperty("error");
  else expect(library.shareFromBot(id, name)).toMatchObject({ library: "installed" });
  expect(readLibrarySkillFile(name)).toBe(after);
  expect(editor.assignedSkills).toContain(name);
  const message = messages.at(-1)!;
  const request = message.card!.skillRequest!;
  expect(library.undoReceipt(id, threadId, message, { ...request, action: "update", shared: request.shared! })).toMatchObject({ state: "undone" });
  expect(library.readBotSkillFile(author, name)).toBe(before);
  expect(editor.assignedSkills).not.toContain(name);
});

it.each(["ask", "auto"] as const)("preserves private Undo in %s mode when the library cannot represent the previous version", (mode) => {
  for (const scenario of ["references", "duplicate"] as const) {
    const { name, author, editor, library, messages, id, threadId, before, after, references, previous, staged, rate } = manualUpdate(mode, scenario);
    if (mode === "auto") expect(rate()).toHaveProperty("error");
    const request = messages.at(-1)!.card!.skillRequest!;
    expect(library.shareFromReceipt(threadId, request.requestId)).toMatchObject({ ok: false });
    expect(library.shareFromBot(id, name)).toHaveProperty("error");
    expect(request.shared).toBeUndefined();
    expect(author.assignedSkills).toEqual([]);
    expect(editor.assignedSkills).toEqual(scenario === "duplicate" ? [name] : []);
    expect(readLibrarySkillFile(name)).toBe(scenario === "duplicate" ? after : null);
    expect(readSkillFile(id, name)).toBe(after);
    expect(undoSkillWrite(id, {
      name, action: "update", stagedId: staged.id, previous: { skillMd: previous.preview, source: previous.source, references: previous.references },
    })).toEqual({ undone: true });
    expect(readSkillFile(id, name)).toBe(before);
    expect(readSkillReferences(id, name)).toEqual(references);
  }
});

it("exports only reviewed script bytes and never carries the local source or unlisted files", () => {
  const { author, library } = team("ask");
  const name = "script-report";
  const main = report(name, 5);
  const script = { path: "scripts/report.py", content: "print('reviewed')" };
  expect(installSkill(author.id, join(root, "private-source"), [{ path: "SKILL.md", content: main }, script])).toMatchObject({ name });
  const folder = skillDirectory(author.id, name, readManifest(author.id)[name]!)!;
  writeFileSync(join(folder, "notes.txt"), "not reviewed");
  const collected = skillExport(library).collectExportSkills([author], [name]);
  expect(collected.get(author.id)?.[0]).not.toHaveProperty("source");
  const reviewed = library.readBotSkillFiles(author, name);
  expect(reviewed?.map((file) => ({
    path: file.path, content: typeof file.content === "string" ? file.content : Buffer.from(file.content).toString(),
  }))).toEqual([script]);
  writeFileSync(join(folder, script.path), "print('changed')");
  expect(library.readBotSkillFiles(author, name)).toBeNull();
});

it("keeps a learned skill intact in Automatic mode and preserves all reference bytes on approval", () => {
  const { author, name, capture, original, offer, propose, restart } = existingSkill("weekly-findings");
  expect(offer("create")).toHaveProperty("error");
  expect(original.manifest.referencesSha256).toMatch(/^[a-f0-9]{64}$/);
  const id = propose();
  const resumed = restart();
  expect(capture()).toEqual(original);
  expect(resumed.act(author, { action: "approve", id })).toMatchObject({ drafts: [] });
  const approved = capture();
  expect(approved.main).toEqual(Buffer.from(report(name, 5)));
  expect(approved.manifest.sha256).not.toBe(original.manifest.sha256);
  expect(approved.manifest.referencesSha256).toBe(original.manifest.referencesSha256);
  expect(approved.references).toEqual(original.references);
  expect(readLibrarySkillFile(name)).toBeNull();
});

it("retains the original skill and references when the owner declines the update", () => {
  const { author, original, capture, workshop, propose } = existingSkill("weekly-notes");
  const id = propose();
  expect(workshop.act(author, { action: "reject", id })).toMatchObject({ drafts: [] });
  expect(workshop.act(author, { action: "approve", id })).toHaveProperty("error");
  expect(capture()).toEqual(original);
});

it.each(["SKILL.md", "references/decisions.md"])("refuses stale approval after a manual edit to %s", (path) => {
  const { author, name, capture, original, propose, edit, restart } = existingSkill("monthly-votes");
  const id = propose();
  edit(path, path === "SKILL.md" ? report(name, 3) : "Keep the full vote count.\n");
  const manual = capture();
  if (path === "SKILL.md") expect(manual.manifest.sha256).not.toBe(original.manifest.sha256);
  else {
    expect(manual.manifest.sha256).toBe(original.manifest.sha256);
    expect(manual.manifest.referencesSha256).not.toBe(original.manifest.referencesSha256);
  }
  const resumed = restart();
  expect(resumed.view(author).drafts[0]?.canApprove).toBe(false);
  expect(resumed.act(author, { action: "approve", id })).toHaveProperty("error");
  expect(capture()).toEqual(manual);
  expect(listStagedSkillWrites(author.id)).toEqual([]);
});

it.each(["disabled", "locked", "imported"])("blocks updates and same-name creation for a %s skill", (state) => {
  const { author, name, capture, original, workshop, offer, propose } = existingSkill("protected-record", state === "imported");
  const id = state === "imported" ? undefined : propose();
  if (state === "disabled") expect(setSkillEnabled(author.id, name, false)).toMatchObject({ enabled: false });
  if (state === "locked") {
    const sha256 = original.manifest.sha256;
    expect(workshop.act(author, { action: "lock", name, value: true, sha256 })).not.toHaveProperty("error");
  }
  const before = capture();
  expect(workshop.reviewSkills(author.id).find((s) => s.name === name)).toMatchObject({ editable: false });
  expect(offer("update")).toHaveProperty("error");
  expect(offer("create")).toHaveProperty("error");
  if (id) expect(workshop.act(author, { action: "approve", id })).toHaveProperty("error");
  expect(workshop.view(author).drafts.map((draft) => draft.id)).toEqual(id ? [id] : []);
  expect(capture()).toEqual(before);
  expect(listStagedSkillWrites(author.id)).toEqual([]);
});

it("reserves archived names for explicit restoration and restores the original files", () => {
  const { author, name, capture, original, offer, workshop, restart } = existingSkill("archived-report");
  const { sha256 } = original.manifest;
  const revision = workshop.view(author).skills[0]!.revision;
  expect(workshop.act(author, { action: "archive", name, sha256, revision })).not.toHaveProperty("error");
  expect(offer("create")).toHaveProperty("error");
  expect(readManifest(author.id)[name]).toBeUndefined();
  expect(listStagedSkillWrites(author.id)).toEqual([]);
  const resumed = restart();
  const { skills, drafts } = resumed.view(author);
  expect(drafts).toEqual([]);
  expect(skills).toMatchObject([{ name, archived: true, sha256 }]);
  const versionId = skills[0]!.history.find((revision) => revision.archived)!.id;
  expect(resumed.act(author, { action: "restore", name, sha256, versionId })).not.toHaveProperty("error");
  const restored = capture();
  expect(restored.main).toEqual(original.main);
  expect(restored.manifest.sha256).toBe(sha256);
  expect(restored.references).toEqual(original.references);
  expect(restored.manifest.referencesSha256).toBe(original.manifest.referencesSha256);
});

it.each(["notes.txt", "SKILL.md"])("leaves a manual file untouched when archive detects changes to %s", (path) => {
  const name = "local-changes";
  const { author, workshop } = privateSkill(name, "ask");
  const before = readManifest(author.id)[name]!;
  expect(before.referencesSha256).toBeUndefined();
  const directory = skillDirectory(author.id, name, before)!;
  const manual = Buffer.from("Local notes.\r\nKeep all decisions.\r\n");
  writeFileSync(join(directory, path), manual);
  const main = readFileSync(join(directory, "SKILL.md"));
  expect(workshop.act(author, { action: "archive", name, sha256: before.sha256 })).toHaveProperty("error");
  expect(readManifest(author.id)[name]).toEqual(before);
  expect(readFileSync(join(directory, path))).toEqual(manual);
  expect(readFileSync(join(directory, "SKILL.md"))).toEqual(main);
});


it("refuses an old archive request after a change to the references only", () => {
  const { author, name, capture, workshop, edit } = existingSkill("archive-stale");
  const { revision, sha256 } = workshop.view(author).skills[0]!;
  edit("references/decisions.md", "Record every decision and its owner.\n");
  const manual = capture();
  expect(manual.manifest.sha256).toBe(sha256);
  expect(workshop.act(author, { action: "archive", name, sha256, revision })).toHaveProperty("error");
  expect(capture()).toEqual(manual);
});
