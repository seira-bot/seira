import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import type { WorkshopAction, WorkshopView } from "../shared/skill-workshop.ts";
import type { WireBot } from "../shared/wire.ts";
import { SKILL_REVIEW_MARKER } from "./skill-review.ts";

const name = "decision-notes";
const procedure = (label: string) => `---
name: ${name}
description: Prepare a list of decisions from meeting notes.
---

# Decision notes

## When to Use
- The person asks for a decision list.

## Procedure
1. Read the meeting notes.
2. Give the list the heading "${label}".

## Pitfalls
- Exclude open questions.

## Verification
- Check each decision against the notes.
`;

it("keeps identically named rules in separate project prompts and refuses approval after a task moves", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "seira-skill-projects-"));
  const routes = join(scratch, "routes.json");
  const fixture = await launchVerificationServer({
    ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TOOL_CALLS: "[]",
  });
  const { url } = fixture.info;
  const api = async <T>(path: string, method = "GET", body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(new URL(path, url), {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result as T;
  };
  try {
    const features = {
      skillAuthoring: true, skillReview: true, skillReviewSuggest: false, skillReviewScope: "project",
      skillReviewCorrections: true, skillReviewSteps: 100, skillReviewDailyLimit: 8,
    };
    expect(await api("/api/config", "PATCH", { features })).toMatchObject({ features });
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Recorder" }, 201);
    const root = `/api/bots/${bot.id}`;
    const project = async (name: string) =>
      (await api<{ project: { id: string; name: string } }>(root + "/projects", "POST", { name }, 201)).project;
    const task = async (projectId: string) =>
      (await api<{ task: { threadId: string } }>(root + "/tasks", "POST", { projectId, title: "Meeting" }, 201)).task.threadId;
    const view = () => api<WorkshopView>(root + "/skill-workshop");
    const act = (body: WorkshopAction, status = 200) => api<WorkshopView>(root + "/skill-workshop", "POST", body, status);
    async function send(threadId: string, text: string) {
      const target = ["--bot", bot.id, "--task", threadId, "--url", url];
      await runControlSeira(["send", ...target, "--text", text]);
      expect(await runControlSeira(["wait", ...target, "--timeout", "30"])).toMatchObject({ status: "settled" });
      const dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { systemPrompt: string };
      return dump.systemPrompt;
    }
    async function propose(room: { id: string; name: string }, label: string) {
      const change = { action: "create", scope: "bot", skill_md: procedure(label), gist: "Use the agreed heading." };
      writeFileSync(routes, JSON.stringify({ [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [change] }) }));
      const thread = await task(room.id);
      await send(thread, "Always use the agreed heading for decision lists.");
      const find = async () => (await view()).drafts.find((draft) => draft.project === room.name);
      await expect.poll(find, { timeout: 20_000 }).toMatchObject({
        scope: "project", name, before: "", after: change.skill_md, canApprove: true,
      });
      return { id: (await find())!.id, thread };
    }

    const a = await project("Website");
    const b = await project("Research");
    const first = "Orchid decisions";
    const second = "Marigold outcomes";
    const stale = await propose(a, first);
    await api(root + "/tasks/" + stale.thread, "PATCH", { projectId: b.id });
    await act({ action: "approve", id: stale.id }, 409);
    expect((await view()).projects).toHaveLength(0);
    await act({ action: "reject", id: stale.id });

    await act({ action: "approve", id: (await propose(a, first)).id });
    const result = await act({ action: "approve", id: (await propose(b, second)).id });
    expect(result.projects).toHaveLength(2);
    expect(result.skills.some((item) => item.name === name)).toBe(false);
    const prompt = async (id: string) => send(await task(id), "List the decisions from the meeting.");
    const left = await prompt(a.id);
    expect(left).toContain(first);
    expect(left).not.toContain(second);
    const right = await prompt(b.id);
    expect(right).toContain(second);
    expect(right).not.toContain(first);

    const rule = result.projects.find((item) => item.project === a.name)!;
    const remaining = await act({ action: "removeProject", id: rule.id });
    expect(remaining.projects).toMatchObject([{ project: b.name, skillMd: procedure(second) }]);
    expect(await prompt(a.id)).not.toContain(first);
  } finally {
    await fixture.close();
    rmSync(scratch, { force: true, recursive: true });
  }
}, 120_000);
