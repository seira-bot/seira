import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import type { WorkshopAction, WorkshopView } from "../shared/skill-workshop.ts";
import type { WireBot } from "../shared/wire.ts";
import { SKILL_REVIEW_MARKER } from "./skill-review.ts";

const name = "weekly-decisions";
const skill = (limit: number) => `---
name: ${name}
description: Write a weekly report from decision notes.
---

# Weekly report

## When to Use
- The person asks for a weekly report.

## Procedure
1. Read the decision notes.
2. Use at most ${limit} bullets.

## Pitfalls
- Keep every decision, even in a short report.

## Verification
- Compare each decision with the notes.
`;

it("stages a correction without tool calls and protects the active skill against locked and stale approvals", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "seira-workshop-"));
  const routes = join(scratch, "routes.json");
  const fixture = await launchVerificationServer({
    ...process.env, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TOOL_CALLS: "[]",
  });
  const { url } = fixture.info;
  const api = async <T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> => {
    const response = await fetch(new URL(path, url), {
      method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(expected);
    return result as T;
  };
  try {
    const features = {
      skillAuthoring: true, skillReview: true, skillReviewSuggest: true, skillReviewScope: "bot",
      skillReviewCorrections: true, skillReviewSteps: 100, skillReviewDailyLimit: 8,
    };
    expect(await api("/api/config", "PATCH", { features })).toMatchObject({ features });
    const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Reporter" }, 201);
    const root = `/api/bots/${bot.id}`;
    const workshop = root + "/skill-workshop";
    const view = () => api<WorkshopView>(workshop);
    const live = () => api<{ text: string }>(root + "/skills/" + name).then((result) => result.text);
    const act = (action: WorkshopAction, status = 200) => api(workshop, "POST", action, status);
    async function suggest(action: "create" | "update", limit: number, text: string) {
      const change = { action, skill_name: name, scope: "bot", skill_md: skill(limit), gist: "Keep every decision." };
      writeFileSync(routes, JSON.stringify({ [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [change] }) }));
      const target = ["--bot", bot.id, "--task", bot.threadId, "--url", url];
      await runControlSeira(["send", ...target, "--text", text]);
      expect(await runControlSeira(["wait", ...target, "--timeout", "30"])).toMatchObject({ status: "settled" });
      const find = async () => (await view()).drafts.find((draft) => draft.name === name && draft.after === change.skill_md);
      await expect.poll(find, { timeout: 20_000 }).toMatchObject({
        name, scope: "bot", reason: change.gist, recipients: [bot.name],
      });
      return (await find())!;
    }

    const first = await suggest("create", 5, "Mulai sekarang, selalu tulis laporan mingguan dalam lima poin.");
    expect(first.before).toBe("");
    expect((await view()).skills.some((s) => s.name === name)).toBe(false);
    await act({ action: "reject", id: first.id });
    expect((await view()).drafts).toHaveLength(0);
    await api(root + "/skills/" + name, "GET", undefined, 404);

    const accepted = await suggest("create", 5, "Always use at most five bullets in each weekly report.");
    expect(accepted.id).not.toBe(first.id);
    await act({ action: "approve", id: accepted.id });
    expect(await live()).toBe(skill(5));
    const entry = async () => (await view()).skills.find((s) => s.name === name)!;
    const { sha256 } = await entry();

    const revision = await suggest("update", 4, "From now on, keep weekly reports to four bullets.");
    expect(revision.before).toBe(skill(5));
    await act({ action: "lock", name, sha256, value: true });
    expect((await entry()).locked).toBe(true);
    await act({ action: "approve", id: revision.id }, 409);
    expect(await live()).toBe(skill(5));
    await act({ action: "lock", name, sha256, value: false });

    const later = await suggest("update", 3, "Always use three bullets for weekly reports.");
    await act({ action: "approve", id: later.id });
    expect(await live()).toBe(skill(3));
    await act({ action: "approve", id: revision.id }, 409);
    expect(await live()).toBe(skill(3));
    await act({ action: "reject", id: revision.id });

    const current = await entry();
    expect(current.sha256).not.toBe(sha256);
    await act({ action: "pin", name, sha256: current.sha256, value: true });
    expect((await entry()).pinned).toBe(true);
    await act({ action: "archive", name, sha256: current.sha256 }, 409);
    expect(await live()).toBe(skill(3));
    await act({ action: "pin", name, sha256: current.sha256, value: false });
    const versionId = current.history.find((revision) => revision.sha256 === sha256)!.id;
    await act({ action: "restore", name, versionId, sha256: current.sha256 });
    expect(await live()).toBe(skill(5));
    await act({ action: "archive", name, sha256 });
    const archived = await entry();
    expect(archived.archived).toBe(true);
    await api(root + "/skills/" + name, "GET", undefined, 404);
    const archiveId = archived.history.find((item) => item.archived)!.id;
    await act({ action: "restore", name, sha256, versionId: archiveId });
    expect((await entry()).archived).toBe(false);
    expect(await live()).toBe(skill(5));
  } finally {
    await fixture.close();
    rmSync(scratch, { force: true, recursive: true });
  }
}, 120_000);
