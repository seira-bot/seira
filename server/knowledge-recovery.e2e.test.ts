import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { runControlSeira } from "../scripts/control-seira.ts";
import type { WorkshopView } from "../shared/skill-workshop.ts";
import type { WireBot } from "../shared/wire.ts";
import type { RoutineRun } from "./routines.ts";
import { SKILL_REVIEW_MARKER } from "./skill-review.ts";
import { createBook } from "./skill-workshop/book.ts";
import { createLedger } from "./skill-workshop/ledger.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

it("holds an interrupted scheduled command and never repeats its usage or revives a superseded rating after 129 events", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "seira-recovery-"));
  const gate = join(scratch, "finish"), routes = join(scratch, "routes.json"), dumps = join(scratch, "turns");
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(scratch, { force: true, recursive: true }); });
  mkdirSync(dumps);
  writeFileSync(gate, "finish");
  vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
  vi.stubEnv("FAKE_CLAUDE_SLOW_FINISH_GATE", gate);
  vi.stubEnv("FAKE_CLAUDE_TEXT_ROUTES", routes);
  vi.stubEnv("FAKE_CLAUDE_TOOL_CALLS", "[]");
  vi.stubEnv("FAKE_CLAUDE_DUMP_DIR", dumps);
  const server = await launchRestartableServer();
  onTestFinished(() => server.close());
  const api = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(server.url + path, {
      method, headers: { "content-type": "application/json", origin: server.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok, `${method} ${path} returned ${response.status}`).toBe(true);
    return response.json() as Promise<T>;
  };
  const name = "weekly-decisions";
  const skill = `---\nname: ${name}\ndescription: Summarize weekly decisions.\n---\n\n# Weekly decisions\n\n## When to Use\nWhen asked for a weekly summary.\n\n## Procedure\n1. Read the notes.\n2. List each decision in one sentence.\n\n## Pitfalls\nDo not drop exceptions.\n\n## Verification\nCheck each sentence against the notes.\n`;
  const change = { action: "create", skill_name: name, scope: "bot", skill_md: skill, gist: "Keep every decision." };
  writeFileSync(routes, JSON.stringify({ [SKILL_REVIEW_MARKER]: JSON.stringify({ changes: [change] }) }));
  await api("/api/config", "PATCH", { features: {
    skillAuthoring: true, skillReview: true, skillReviewSuggest: true, skillReviewScope: "bot", skillReviewCorrections: true,
  } });
  const { bot } = await api<{ bot: WireBot }>("/api/bots", "POST", { name: "Reporter" });
  const workshop = `/api/bots/${bot.id}/skill-workshop`;
  const view = () => api<WorkshopView>(workshop);
  const target = ["--bot", bot.id, "--task", bot.threadId, "--url", server.url];
  await runControlSeira(["send", ...target, "--text", "From now on, always keep every decision in the weekly summary."]);
  await runControlSeira(["wait", ...target, "--timeout", "20"]);
  const draft = async () => (await view()).drafts.find((entry) => entry.name === name);
  await expect.poll(draft, { timeout: hostTimeout(10_000) }).toBeDefined();
  await api(workshop, "POST", { action: "approve", id: (await draft())!.id });
  rmSync(gate);
  const marker = "scheduled-recovery-case";
  const { routine } = await api<{ routine: { id: string } }>("/api/routines", "POST", {
    name: "Weekly summary", botId: bot.id, prompt: `/${name} ${marker}`, schedule: { type: "once", at: Date.now() + 1_000 },
  });
  const live = async () => (await api<{ runs: RoutineRun[] }>("/api/routines")).runs.find((run) => run.routineId === routine.id);
  const entry = async () => (await view()).skills.find((item) => item.name === name);
  const delivered = () => readdirSync(dumps).filter((file) => file.endsWith(".json")).flatMap((file) => {
    const turn: { prompt: unknown } = JSON.parse(readFileSync(join(dumps, file), "utf8"));
    const prompt = JSON.stringify(turn.prompt);
    return prompt.includes(marker) ? [prompt] : [];
  });
  await expect.poll(entry, { timeout: hostTimeout(15_000) }).toMatchObject({ calls: 1 });
  await expect.poll(delivered, { timeout: hostTimeout(10_000) }).toEqual([expect.stringContaining(`The user ran your ${name} skill`)]);
  expect(await live()).toMatchObject({ status: "running", triggerSource: "schedule" });
  await server.stop();

  const file = join(server.dataDir, "routines.json");
  const disk: { runs: RoutineRun[] } = JSON.parse(readFileSync(file, "utf8"));
  const interrupted = disk.runs.find((run) => run.routineId === routine.id)!;
  expect(["running", "waiting", "queued"]).not.toContain(interrupted.status);
  const receipt = interrupted.command!.receipts[0]!;
  expect(receipt).toMatchObject({ status: "accepted", turnId: expect.any(String) });

  // A crash after the ledger write but before the rating card and receipt marker leaves this exact combination.
  const root = join(server.dataDir, "skill-workshop");
  const books = createBook(join(root, "proposals"));
  const book = books.read(bot.id);
  const call = book.calls.find((item) => item.name === name && item.threadId === interrupted.threadId)!;
  expect(call).toMatchObject({ context: expect.any(String), revision: expect.any(String) });
  receipt.calls = [{ name, sha256: call.sha256, revision: call.revision!, context: call.context! }];
  writeFileSync(file, JSON.stringify(disk));
  books.save(bot.id, { ...book, calls: book.calls.filter((item) => item.id !== call.id) });
  const ledger = createLedger(root);
  for (let i = 0; i < 129; i++) ledger.record(bot.id, name, call.revision!, "call", `later-${i}`, call.context);
  writeFileSync(gate, "finish");
  await server.start();
  expect(await live()).toMatchObject({ id: interrupted.id, status: "failed", error: expect.stringContaining("received this command") });
  expect(await entry()).toMatchObject({ calls: 130 });
  expect(books.read(bot.id).calls.some((row) => row.id === call.id)).toBe(false);
  const resumed: { runs: RoutineRun[] } = JSON.parse(readFileSync(file, "utf8"));
  expect(resumed.runs.find((run) => run.id === interrupted.id)!.command!.receipts[0]!.calls).toBeUndefined();
  expect(delivered()).toHaveLength(1);
}, hostTimeout(60_000));
