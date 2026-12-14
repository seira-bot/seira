import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";

import type { AppConfig } from "./config.ts";
import type { SkillsLibraryHostDeps } from "./host/skills-library.ts";
import type { BotRecord, Message, Store } from "./store.ts";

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
const { applySkillWriteWithReceipt } = await import("./skills.ts");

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
  const find = (id: string) => bots.find((b) => b.id === id);
  const store = {
    bots, bot: find, botByThread: (id: string) => bots.find((b) => b.threadId === id),
    groupByThread: () => undefined, taskByThread: () => undefined,
    patchBot: (id: string, patch: Partial<BotRecord>) => Object.assign(find(id)!, patch),
    messagesFor: () => messages, activePath: () => messages,
    patchMessage: (_thread: string, id: string, patch: Partial<Message>) =>
      Object.assign(messages.find((m) => m.id === id)!, patch),
  } as unknown as Store;
  const cfg = { features: {
    skillAuthoring: true, skillReview: true, skillReviewScope: "bot", skillReviewSuggest: false,
    skillsLibrary: true, shareLearnedSkills: mode,
  } } as AppConfig;
  const appendSkillRequestCard: SkillsLibraryHostDeps["appendSkillRequestCard"] = ({ botId, threadId, staged, shared }) => {
    const requestId = randomUUID();
    messages.push({
      id: randomUUID(), role: "bot", kind: "options", at: Date.now(),
      card: {
        title: "Skill", subtitle: staged.gist, options: [], requestId, autoApplied: true, answered: "allow",
        skillRequest: {
          version: 1, requestId, botId, threadId, stagedId: staged.id, action: staged.action, name: staged.name,
          source: staged.source, gist: staged.gist, sha256: staged.sha256, warnings: staged.warnings, createdAt: Date.now(), shared,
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
        return applySkillWriteWithReceipt(owner.id, staged, () => {
          appendSkillRequestCard({ botId: owner.id, threadId, staged, applied: true });
        });
      },
    });
    library.observeSkills(workshop);
    return workshop;
  };
  return { author, editor, library, restart, workshop: restart() };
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
    library.expandSkillCommand(author, author.threadId, text, undefined, [{ sendId, text }], true);
  };
  const outcome = (passed: boolean) => workshop.act(author, { action: "outcome", name, sha256, passed });
  const share = () => workshop.act(author, { action: "share", name, sha256 });
  return { ...fixture, entry, call, outcome, share };
}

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
