import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { LimitResetClock, UNNAMED_LIMIT_MS } from "../limit-resets.ts";
import { parseOpenCodeUsage } from "../plan-usage.ts";
import { MODEL_HOLD_MS, OUTAGE_HOLD_MS, OUTAGE_MAX_HOLD_MS, SIGNED_OUT_RECHECK_MS, SIGNED_OUT_REPEAT_MS, createLimitTakeover, outageStop, signedOutStop, type LimitTakeoverDeps, type TakeoverEngine } from "./limit-takeover.ts";

const NOW = Date.parse("2026-10-27T10:00:00Z");
const HOUR = 3_600_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const TOOLS = { agentsMcp: true, customMcp: true, composioMcp: true } as unknown as TakeoverEngine["capabilities"];

function engine(instanceId: string, driverKind: string, models: string[], extra: Partial<TakeoverEngine> = {}): TakeoverEngine {
  return {
    instanceId, driverKind,
    snapshot: { state: "available", authenticated: true },
    models: { default: models[0]!, options: models.map((id) => ({ id, label: id })) },
    capabilities: TOOLS,
    ...extra,
  };
}

const CLAUDE = engine("claude", "claudeAgent", ["claude-opus-5-5", "claude-sonnet-5"]);
const CODEX = engine("codex", "codex", ["gpt-6", "gpt-6-mini"]);
const GO = engine("opencode", "opencode", ["go-default"]);
const NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode Go" };
const on = (instanceId: string, model: string): ModelSelection => ({ instanceId, model });
const KAI = { id: "kai", name: "Kai" };

const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-limit-takeover-"));
  dirs.push(dir);
  return dir;
};

/** `dir`: the data folder, the same one again for a restart. */
function takeover(overrides: Partial<LimitTakeoverDeps> = {}, dir = freshDir()) {
  const now = { at: NOW };
  const told: Array<{ bot: string; text: string }> = [];
  const record = vi.fn();
  const instance = createLimitTakeover({
    file: join(dir, "limit-notices.json"),
    holdsFile: join(dir, "limit-takeover-holds.json"),
    engines: () => [CLAUDE, CODEX, GO],
    configs: () => ({}),
    context: {},
    blockedUntil: () => null,
    chosen: () => [],
    engineName: (id) => NAMES[id] ?? id,
    tell: (bot, text) => { told.push({ bot: bot.name, text }); },
    record,
    now: () => now.at,
    ...overrides,
  });
  return { instance, told, record, now };
}

describe("which AI carries on while one is limited", () => {
  it.each([
    ["zai-coding-plan/glm-5.3", "zai/glm-5.3"],
    ["typed::zai-coding-plan/glm-5.3", "opencode/example-free"],
    ["zai/glm-5.3", "zai-coding-plan/glm-5.3"],
  ])("requires an explicit backup to switch from %s to %s", (from, to) => {
    const engines = () => [engine("opencode", "opencode", [to, from])];
    const backup = on("opencode", to);
    const current = on("opencode", from);
    expect(takeover({ engines }).instance.backups("kai", current, "model")).toEqual([]);
    expect(takeover({ engines, chosen: () => [backup] }).instance.backups("kai", current, "model")).toEqual([backup]);
  });

  it("keeps a bot on OpenCode Zen's free models while only the Go subscription's meter is full", () => {
    const openCode = engine("opencode", "opencode", ["opencode-go/kimi-k2", "opencode/big-pickle"]);
    const clock = new LimitResetClock({ accounts: () => [{ id: "opencode", name: "OpenCode", driver: "opencode", environment: {} }], now: () => NOW });
    clock.noteUsage({ fetchedAt: new Date(NOW).toISOString(), providers: [{ id: "opencode", name: "OpenCode", driver: "opencode", ok: true, error: null,
      ...parseOpenCodeUsage({ usage: { rolling: { percent: 100, resetsAt: new Date(NOW + HOUR).toISOString() }, weekly: { percent: 50, resetsAt: new Date(NOW + 48 * HOUR).toISOString() } } }) }] });
    const { instance } = takeover({ engines: () => [openCode, CLAUDE, CODEX], blockedUntil: (id, model) => clock.blockedUntil(id, model), resetAt: (id, model) => clock.resetAt(id, model),
      chosen: () => [on("claude", "claude-opus-5-5")] });
    expect(instance.heldAtStart(KAI, on("opencode", "opencode/big-pickle")), "a free model has its own allowance").toBeNull();
    expect(instance.heldAtStart(KAI, on("opencode", "opencode-go/kimi-k2"))).toEqual({ scope: "engine", resetsAt: NOW + HOUR });
    const chosen = takeover({ engines: () => [openCode, CLAUDE, CODEX], blockedUntil: (id, model) => clock.blockedUntil(id, model), chosen: () => [on("opencode", "opencode/big-pickle")] }).instance;
    expect(chosen.backups("kai", on("claude", "claude-opus-5-5"))[0], "a free model the person chose still carries on for another AI").toEqual(on("opencode", "opencode/big-pickle"));
    clock.noteRefusal("opencode", NOW + HOUR / 2);
    const free = instance.heldAtStart(KAI, on("opencode", "opencode/big-pickle"));
    expect(free?.resetsAt, "a refused free model waits for the refusal's reset, not the Go meter's later one").toBe(clock.blockedUntil("opencode", "opencode/big-pickle"));
    expect(free?.resetsAt).toBeLessThan(NOW + HOUR);
  });

  it("carries on only with a backup the person chose, one that bills each use included", () => {
    const apiClaude = engine("claude-api", "claudeAgent", ["claude-opus-5-5"], { access: "api" });
    const keyedClaude = engine("claude-key", "claudeAgent", ["claude-opus-5-5"]);
    const keyed = { "claude-key": { environment: { ANTHROPIC_API_KEY: "sk-ant-fixture" } } } as unknown as InstanceConfigMap;
    expect(takeover({ engines: () => [CODEX, apiClaude] }).instance.backups("kai", on("codex", "gpt-6"))).toEqual([]);
    expect(takeover({ engines: () => [CODEX, keyedClaude], configs: () => keyed }).instance.backups("kai", on("codex", "gpt-6"))).toEqual([]);
    expect(takeover({ engines: () => [CODEX, apiClaude, GO] }).instance.backups("kai", on("codex", "gpt-6")), "nor one on a plan").toEqual([]);
    expect(takeover({ engines: () => [CODEX, apiClaude], chosen: () => [on("claude-api", "claude-opus-5-5")] }).instance.backups("kai", on("codex", "gpt-6")))
      .toEqual([on("claude-api", "claude-opus-5-5")]);
  });

  it("names every backup the person chose, also one that cannot run now, unless nothing carries on by itself", () => {
    const chosen = () => [on("claude", "claude-opus-5-5"), on("codex", "gpt-6-mini")];
    const limited = { chosen, blockedUntil: (id: string) => id === "claude" ? NOW + HOUR : null };
    expect(takeover(limited).instance.chosenBackups("kai", on("opencode", "go-default"))).toEqual(chosen());
    expect(takeover({ ...limited, enabled: () => false }).instance.chosenBackups("kai", on("opencode", "go-default"))).toEqual([]);
  });

  it("takes the backups the person chose, in their order, and never the limited AI", () => {
    const { instance } = takeover({ chosen: () => [on("opencode", "go-default"), on("codex", "gpt-6-mini"), on("claude", "claude-opus-5-5")] });
    expect(instance.backups("kai", on("codex", "gpt-6"))).toEqual([on("opencode", "go-default"), on("claude", "claude-opus-5-5")]);
  });

  it("picks no other AI by itself: with no backup chosen the bot waits for the reset", () => {
    const { instance, told } = takeover({ blockedUntil: (id) => (id === "codex" ? NOW + HOUR : null) });
    expect(instance.backups("kai", on("codex", "gpt-6")), "Claude and OpenCode Go are set up, but not chosen").toEqual([]);
    expect(instance.heldAtStart(KAI, on("codex", "gpt-6")), "the AI is tried as usual and the limit tells the person").toBeNull();
    instance.tell(KAI, on("codex", "gpt-6"), { resetsAt: NOW + HOUR });
    expect(told[0]!.text).toMatch(/^Codex reached its limit until .+, so Kai waits until then: no backup you chose can take over\.$/);
  });

  it("for one model's own limit tries that AI's default model first, and never the limited model", () => {
    const { instance } = takeover({ chosen: () => [on("codex", "gpt-6")] });
    expect(instance.backups("kai", on("claude", "claude-sonnet-5"), "model")).toEqual([on("claude", "claude-opus-5-5"), on("codex", "gpt-6")]);
    expect(instance.backups("kai", on("claude", "claude-opus-5-5"), "credits")).toEqual([on("codex", "gpt-6")]);
    expect(takeover().instance.backups("kai", on("claude", "claude-sonnet-5"), "model"), "the same AI's default model, with no backup chosen").toEqual([on("claude", "claude-opus-5-5")]);
  });

  it("leaves out an AI that is signed out, held by its own limit, short of this AI's tools, or another sign-in to the same plan", () => {
    const signedOut = engine("claude", "claudeAgent", ["claude-opus-5-5"], { snapshot: { state: "available", authenticated: false } });
    const claudeChosen = { chosen: () => [on("claude", "claude-opus-5-5"), on("opencode", "go-default")] };
    expect(takeover({ engines: () => [signedOut, CODEX], ...claudeChosen }).instance.backups("kai", on("codex", "gpt-6"))).toEqual([]);
    expect(takeover({ blockedUntil: (id) => (id === "claude" ? NOW + HOUR : null), ...claudeChosen }).instance.backups("kai", on("codex", "gpt-6")))
      .toEqual([on("opencode", "go-default")]);
    const fewerTools = engine("claude", "claudeAgent", ["claude-opus-5-5"], { capabilities: { agentsMcp: true } as unknown as TakeoverEngine["capabilities"] });
    expect(takeover({ engines: () => [fewerTools, CODEX], ...claudeChosen }).instance.backups("kai", on("codex", "gpt-6"))).toEqual([]);
    const secondCodex = engine("codex-2", "codex", ["gpt-6"]);
    expect(takeover({ engines: () => [CODEX, secondCodex], chosen: () => [on("codex-2", "gpt-6")] }).instance.backups("kai", on("codex", "gpt-6")),
      "never another sign-in to the same plan").toEqual([]);
    const keyed = { "codex-2": { environment: { OPENAI_API_KEY: "sk-test" } } } as unknown as InstanceConfigMap;
    expect(takeover({ engines: () => [CODEX, secondCodex], configs: () => keyed, chosen: () => [on("codex-2", "gpt-6")] }).instance.backups("kai", on("codex", "gpt-6")),
      "a pay-per-use key on the same AI is fine as a backup the person chose").toEqual([on("codex-2", "gpt-6")]);
  });

  it("keeps a backup's own effort, and gives one without the conversation's when that AI has it", () => {
    const levels = (instance: TakeoverEngine, effortLevels: string[], modelVariants = false) => ({ ...instance, capabilities: { ...TOOLS, effortLevels, modelVariants } as unknown as TakeoverEngine["capabilities"] });
    const from: ModelSelection = { ...on("claude", "claude-opus-5-5"), effort: "high" };
    const engines = () => [CLAUDE, levels(CODEX, ["low", "high"]), levels(GO, ["low"], true)];
    const chosen = (...list: ModelSelection[]) => takeover({ engines, chosen: () => list }).instance.backups("kai", from);
    expect(chosen(on("codex", "gpt-6"))).toEqual([{ ...on("codex", "gpt-6"), effort: "high" }]);
    expect(chosen({ ...on("codex", "gpt-6"), effort: "low" })).toEqual([{ ...on("codex", "gpt-6"), effort: "low" }]);
    expect(chosen({ ...on("codex", "gpt-6"), effort: "max" }), "a level that AI lacks is dropped").toEqual([{ ...on("codex", "gpt-6"), effort: "high" }]);
    expect(chosen(on("opencode", "go-default"))).toEqual([on("opencode", "go-default")]);
    expect(chosen({ ...on("opencode", "go-default"), variant: "thinking" })).toEqual([{ ...on("opencode", "go-default"), variant: "thinking" }]);
  });

  it("has none for an AI it doesn't know", () => {
    expect(takeover().instance.backups("kai", on("gone", "m"))).toEqual([]);
  });
});

describe("a model's own limit", () => {
  const error = (limit: "model" | "credits" | "engine", limitResetsAt?: number) => ({
    eventId: "e", provider: "claudeAgent", createdAt: new Date(NOW).toISOString(), threadId: "t1",
    type: "runtime.error", message: "limit", limit, ...(limitResetsAt ? { limitResetsAt } : {}),
  }) as RuntimeEvent;

  it("holds that model alone until the reset it named, at most six hours, an hour when it named none, and not once it works", () => {
    const { instance, now } = takeover({ chosen: () => [on("claude", "claude-opus-5-5"), on("opencode", "go-default")] });
    instance.noteRuntimeEvent("kai", on("claude", "claude-opus-5-5"), error("model", NOW + 2 * HOUR));
    expect(instance.modelHeld(on("claude", "claude-opus-5-5"))).toEqual({ until: NOW + 2 * HOUR, resetsAt: NOW + 2 * HOUR, scope: "model" });
    expect(instance.modelHeld(on("claude", "claude-sonnet-5")), "the AI's other models still work").toBeNull();
    instance.noteRuntimeEvent("kai", on("claude", "claude-opus-5-5"), error("model", NOW + 50 * HOUR));
    expect(instance.modelHeld(on("claude", "claude-opus-5-5")), "tried again after six hours, the named reset kept")
      .toEqual({ until: NOW + MODEL_HOLD_MS, resetsAt: NOW + 50 * HOUR, scope: "model" });
    instance.holdModel(on("claude", "claude-sonnet-5"), "credits");
    expect(instance.modelHeld(on("claude", "claude-sonnet-5"))).toEqual({ until: NOW + UNNAMED_LIMIT_MS, scope: "credits" });
    instance.noteRuntimeEvent("kai", on("codex", "gpt-6"), error("engine"));
    expect(instance.modelHeld(on("codex", "gpt-6")), "an engine's own limit is the reset clock's to hold").toBeNull();
    expect(instance.backups("kai", on("codex", "gpt-6")), "a held model carries on nothing").toEqual([on("opencode", "go-default")]);

    instance.worked("kai", on("claude", "claude-opus-5-5"));
    expect(instance.modelHeld(on("claude", "claude-opus-5-5"))).toBeNull();
    now.at = NOW + UNNAMED_LIMIT_MS + 1;
    expect(instance.modelHeld(on("claude", "claude-sonnet-5"))).toBeNull();
  });

  it("shares a plan hold between typed and listed OpenCode models", () => {
    const { instance } = takeover();
    const listed = on("opencode", "zai-coding-plan/glm-5.3");
    const typed = on("opencode", `typed::${listed.model}`);
    instance.noteRuntimeEvent("kai", typed, { ...error("model"), limitModels: [listed.model] } as RuntimeEvent);
    expect(instance.modelHeld(typed)).toMatchObject({ scope: "model" });
    expect(instance.modelHeld(on("opencode", "zai/glm-5.3"))).toBeNull();
    instance.worked("kai", typed);
    expect(instance.modelHeld(listed)).toBeNull();
  });

  it("holds every model one shared allowance covers", () => {
    const { instance } = takeover();
    instance.noteRuntimeEvent("kai", on("claude", "claude-opus-5-5"),
      { ...error("model", NOW + 2 * HOUR), limitModels: ["claude-opus-5-5", "claude-sonnet-5"] } as RuntimeEvent);
    expect(instance.modelHeld(on("claude", "claude-opus-5-5"))).toEqual({ until: NOW + 2 * HOUR, resetsAt: NOW + 2 * HOUR, scope: "model" });
    expect(instance.modelHeld(on("claude", "claude-sonnet-5")), "the same allowance holds it too")
      .toEqual({ until: NOW + 2 * HOUR, resetsAt: NOW + 2 * HOUR, scope: "model" });
    expect(instance.modelHeld(on("codex", "gpt-6")), "another AI is untouched").toBeNull();
  });
});

describe("what the person hears", () => {
  it("says once per bot for each stretch of a limit what carries on, and again once a turn on that AI worked", () => {
    const { instance, told } = takeover();
    const resetsAt = NOW + 4 * HOUR;
    instance.tell(KAI, on("codex", "gpt-6"), { resetsAt, scope: "engine", backup: on("claude", "claude-opus-5-5") });
    instance.tell(KAI, on("codex", "gpt-6"), { resetsAt, scope: "engine", backup: on("claude", "claude-opus-5-5") });
    instance.tell({ id: "rosa", name: "Rosa" }, on("codex", "gpt-6"), { resetsAt });
    expect(told.map((entry) => entry.bot)).toEqual(["Kai", "Rosa"]);
    expect(told[0]!.text).toMatch(/^Codex reached its limit until .+, so Kai is using Claude meanwhile\.$/);
    expect(told[1]!.text).toMatch(/^Codex reached its limit until .+, so Rosa waits until then: no backup you chose can take over\.$/);
    instance.worked("kai", on("codex", "gpt-6"));
    instance.tell(KAI, on("codex", "gpt-6"), { resetsAt, backup: on("claude", "claude-opus-5-5") });
    expect(told).toHaveLength(3);
  });

  it("names the model for a model's own limit, and the same AI's other model when that carries on", () => {
    const { instance, told } = takeover();
    instance.tell(KAI, on("claude", "claude-sonnet-5"), { scope: "credits", backup: on("claude", "claude-opus-5-5") });
    instance.tell(KAI, on("claude", "claude-opus-5-5"), { scope: "model", backup: on("codex", "gpt-6") });
    expect(told.map((entry) => entry.text)).toEqual([
      "Claude claude-sonnet-5's extra usage credits are used up, so Kai is using Claude claude-opus-5-5 meanwhile.",
      "Claude claude-opus-5-5 reached its limit, so Kai is using Codex meanwhile.",
    ]);
  });

  it("files one incident per bot for each stretch of a limit, apart from the person's notice", () => {
    const { instance, told } = takeover();
    const resetsAt = NOW + 4 * HOUR;
    instance.tell(KAI, on("codex", "gpt-6"), { resetsAt });
    expect(instance.firstIncident("kai", on("codex", "gpt-6"), "engine", resetsAt), "the notice is not the incident").toBe(true);
    expect(instance.firstIncident("kai", on("codex", "gpt-6"), "engine", resetsAt)).toBe(false);
    expect(instance.firstIncident("rosa", on("codex", "gpt-6"), "engine", resetsAt)).toBe(true);
    expect(instance.firstIncident("kai", on("claude", "claude-opus-5-5"), "model"), "another limit is another stretch").toBe(true);
    instance.worked("kai", on("codex", "gpt-6"));
    expect(instance.firstIncident("kai", on("codex", "gpt-6"), "engine", resetsAt), "a new stretch once it worked").toBe(true);
    expect(told).toHaveLength(1);
  });

  it("records a conversation that moved, so it goes back once the limit resets", () => {
    const { instance, record } = takeover();
    instance.moved("kai", "t1", on("codex", "gpt-6"), on("claude", "claude-opus-5-5"), NOW + HOUR);
    instance.moved("kai", "t2", on("codex", "gpt-6"), on("claude", "claude-opus-5-5"));
    expect(record.mock.calls.map(([failover]) => failover)).toEqual([
      { botId: "kai", threadId: "t1", from: on("codex", "gpt-6"), to: on("claude", "claude-opus-5-5"), resetsAt: NOW + HOUR, at: NOW },
      { botId: "kai", threadId: "t2", from: on("codex", "gpt-6"), to: on("claude", "claude-opus-5-5"), resetsAt: null, at: NOW },
    ]);
  });
});

describe("a new conversation once an AI is known to be at its limit", () => {
  const event = (threadId: string, type: string, extra: Record<string, unknown> = {}) =>
    ({ eventId: "e", provider: "claudeAgent", createdAt: new Date(NOW).toISOString(), threadId, type, ...extra }) as RuntimeEvent;
  /** The reset clock and the takeover as the server wires them, on one data folder: `boot` again is a restart. */
  function server() {
    const dir = freshDir();
    const at = { now: NOW };
    const boot = () => {
      const clock = new LimitResetClock({ accounts: () => [], now: () => at.now, file: join(dir, "limit-holds.json") });
      const { instance, told } = takeover({ blockedUntil: (id) => clock.blockedUntil(id), resetAt: (id) => clock.resetAt(id), now: () => at.now, chosen: () => [on("codex", "gpt-6")] }, dir);
      return { clock, instance, told };
    };
    return { at, boot };
  }
  /** A turn on Claude that its usage limit refused. */
  const refused = (clock: LimitResetClock, threadId: string, limitResetsAt?: number) => {
    clock.noteRuntimeEvent("claude", event(threadId, "turn.started"));
    clock.noteRuntimeEvent(undefined, event(threadId, "runtime.error", { message: "limit", limit: "engine", ...(limitResetsAt ? { limitResetsAt } : {}) }));
    clock.noteRuntimeEvent(undefined, event(threadId, "turn.completed", { ok: false, stopReason: "quota" }));
  };
  const ROSA = { id: "rosa", name: "Rosa" };

  it("starts every bot's next conversation on the AI that carries on, a restart included, until the limit resets", () => {
    const { at, boot } = server();
    const first = boot();
    refused(first.clock, "t1", NOW + 5 * HOUR);
    expect(first.instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "engine", resetsAt: NOW + 5 * HOUR });
    expect(first.instance.heldAtStart(ROSA, on("claude", "claude-sonnet-5")), "every bot that uses it").toEqual({ scope: "engine", resetsAt: NOW + 5 * HOUR });

    at.now = NOW + 20 * 60_000;
    const restarted = boot();
    expect(restarted.clock.blockedUntil("claude"), "a restart, or a sleep the Cloud was stopped for, still knows the limit").toBe(NOW + 5 * HOUR);
    expect(restarted.instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "engine", resetsAt: NOW + 5 * HOUR });
    expect(restarted.instance.backups("kai", on("claude", "claude-opus-5-5"))).toEqual([on("codex", "gpt-6")]);

    at.now = NOW + 5 * HOUR + 1;
    expect(restarted.instance.heldAtStart(KAI, on("claude", "claude-opus-5-5")), "back on its own AI once the limit resets").toBeNull();
  });

  it("with no reset named, or one already past, holds the AI until it is checked again an hour after its last refusal", () => {
    const { at, boot } = server();
    const { clock, instance } = boot();
    refused(clock, "t1", NOW - 60_000);
    expect(instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "engine" });
    at.now = NOW + UNNAMED_LIMIT_MS - 1;
    expect(boot().instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "engine" });
    at.now = NOW + UNNAMED_LIMIT_MS + 1;
    expect(boot().instance.heldAtStart(KAI, on("claude", "claude-opus-5-5")), "the next turn checks it again").toBeNull();
  });

  it("goes to no AI the thread's approval level can't move to by itself, and then tries its own AI as usual", () => {
    const { boot } = server();
    const { clock, instance } = boot();
    refused(clock, "t1", NOW + 5 * HOUR);
    expect(instance.backups("kai", on("claude", "claude-opus-5-5"), "engine", "edits")).toEqual([]);
    expect(instance.heldAtStart({ ...KAI, approvalMode: "edits" }, on("claude", "claude-opus-5-5"))).toBeNull();
    expect(instance.heldAtStart({ ...KAI, approvalMode: "full" }, on("claude", "claude-opus-5-5"))).toEqual({ scope: "engine", resetsAt: NOW + 5 * HOUR });
  });

  it("is off with the quota switch, unless Automatic recovery has backups of its own for a limit", () => {
    const { boot } = server();
    const { clock } = boot();
    refused(clock, "t1", NOW + 5 * HOUR);
    const off = takeover({ blockedUntil: (id) => clock.blockedUntil(id), enabled: () => false }).instance;
    expect(off.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toBeNull();
    expect(off.heldAtStart(KAI, on("claude", "claude-opus-5-5"), true)).toEqual({ scope: "engine" });
  });

  it("keeps one model's own limit through a restart, and a turn that works on another model leaves it held", () => {
    const dir = freshDir();
    const codexChosen = { chosen: () => [on("codex", "gpt-6")] };
    const { instance } = takeover(codexChosen, dir);
    instance.noteRuntimeEvent("kai", on("claude", "claude-opus-5-5"), event("t1", "runtime.error", { message: "limit", limit: "model", limitResetsAt: NOW + 2 * HOUR }));
    instance.noteRuntimeEvent("kai", on("claude", "claude-sonnet-5"), event("t2", "turn.completed", { ok: true }));
    const restarted = takeover(codexChosen, dir).instance;
    expect(restarted.modelHeld(on("claude", "claude-opus-5-5"))).toEqual({ until: NOW + 2 * HOUR, resetsAt: NOW + 2 * HOUR, scope: "model" });
    expect(restarted.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "model", resetsAt: NOW + 2 * HOUR });
  });

  it("says once per bot what carries on in a conversation that moved at its start, and records it to go back", () => {
    const { instance, told, record } = takeover({ chosen: () => [on("codex", "gpt-6")] });
    expect(instance.carriedOn(KAI, "t1", on("claude", "claude-opus-5-5"), on("codex", "gpt-6"), { scope: "engine", resetsAt: NOW + HOUR }))
      .toEqual([{ name: expect.stringMatching(/^recovery: Claude hit its limit \(resets .+\), so Codex took over\.$/), ok: true }]);
    expect(instance.carriedOn(KAI, "t2", on("claude", "claude-opus-5-5"), on("codex", "gpt-6"), { scope: "engine", resetsAt: NOW + HOUR })).toHaveLength(1);
    expect(told).toHaveLength(1);
    expect(record.mock.calls.map(([failover]) => failover.threadId)).toEqual(["t1", "t2"]);
  });
});

describe("a sign-out that goes on", () => {
  const CLAUDE_ON = on("claude", "claude-opus-5-5");
  const ROSA = { id: "rosa", name: "Rosa" };

  it("says it again once a day across all bots, however often turns are refused in between, until it is signed in", () => {
    const { instance, told, now } = takeover({ where: "on the Cloud" });
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).not.toBeNull();
    for (let turn = 0; turn < 8; turn += 1) {
      now.at += 2 * HOUR;
      expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).toBeNull();
    }
    expect(told).toHaveLength(1);
    now.at += SIGNED_OUT_REPEAT_MS - 16 * HOUR + 1;
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" }), "a day after it was last said").not.toBeNull();
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).toBeNull();
    expect(instance.tell(ROSA, CLAUDE_ON, { scope: "signed-out" }), "another bot's first time is still its own").not.toBeNull();
    now.at += SIGNED_OUT_REPEAT_MS + 1;
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).not.toBeNull();
    expect(instance.tell(ROSA, CLAUDE_ON, { scope: "signed-out" }), "the day's one reminder went to Kai").toBeNull();
    instance.signedIn("claude");
    expect(told).toHaveLength(4);
  });

  it("speaks up when a bot had gone quiet under a long mark, and starts afresh after signing in", () => {
    const dir = freshDir();
    const before = takeover({}, dir);
    before.instance.noteSignedOut("claude");
    expect(before.instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).not.toBeNull();
    expect(before.instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).toBeNull();
    writeFileSync(join(dir, "limit-notices.json"), JSON.stringify({ [`kai\u0000signed-out\u0000claude`]: NOW + 29 * 24 * HOUR }));
    const after = takeover({}, dir);
    after.now.at = NOW + HOUR;
    expect(after.instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" }), "once after the update, then on the schedule").not.toBeNull();
    expect(after.instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).toBeNull();
    after.instance.noteSignedOut("claude");
    after.instance.signedIn("claude");
    after.instance.noteSignedOut("claude");
    expect(after.instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" }), "a new sign-out is told at once").not.toBeNull();
  });

  it("names the bots with nothing to carry on for them, and leaves out those with a backup", () => {
    const mira = { id: "mira", name: "Mira", modelSelection: CLAUDE_ON };
    const lin = { id: "lin", name: "Lin", modelSelection: CLAUDE_ON };
    const { instance } = takeover({ where: "on the Cloud", botsOn: () => [mira, lin] as never, signedOutChosen: (botId) => botId === "lin" ? [on("codex", "gpt-6")] : [] });
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" }))
      .toBe("Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it. Until then Mira can't run: it has no backup.");
  });
});

describe("an AI that is signed out", () => {
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    ({ eventId: "e", provider: "claudeAgent", createdAt: new Date(NOW).toISOString(), threadId: "t1", type, ...extra }) as RuntimeEvent;
  const CLAUDE_ON = on("claude", "claude-opus-5-5");
  /** A turn on Claude that stopped because Claude is signed out, as Claude Code says it. */
  const signedOut = (instance: ReturnType<typeof takeover>["instance"], said = "Invalid API key · Please run /login") => {
    instance.noteRuntimeEvent("kai", CLAUDE_ON, event("runtime.error", { message: said, setup: true }));
    instance.noteRuntimeEvent("kai", CLAUDE_ON, event("turn.completed", { ok: false, stopReason: "auth_required" }));
  };

  it("sends new turns to a backup the person chose, says it once with the way to sign in, and goes back once signed in", () => {
    const { instance, told, record } = takeover({ chosen: () => [on("codex", "gpt-6")], where: "on the Cloud" });
    signedOut(instance);
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toEqual({ scope: "signed-out" });
    expect(instance.backups("kai", CLAUDE_ON, "signed-out")).toEqual([on("codex", "gpt-6")]);
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out" })).toBe("Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it.");
    expect(instance.tell(KAI, CLAUDE_ON, { scope: "signed-out", backup: on("codex", "gpt-6") }), "once, not once a turn").toBeNull();
    signedOut(instance);
    expect(instance.carriedOn(KAI, "t2", CLAUDE_ON, on("codex", "gpt-6"), { scope: "signed-out" }))
      .toEqual([{ name: "recovery: Claude is signed out, so Codex took over.", nameCode: "chat.notice.failoverSignedOut", nameParams: { from: "Claude", to: "Codex" }, ok: true }]);
    expect(told.map((entry) => entry.text)).toEqual(["Claude is signed out on the Cloud. Sign in again in Settings → AI to keep using it."]);
    expect(record.mock.calls.at(-1)![0]).toMatchObject({ threadId: "t2", why: "signed-out", resetsAt: null });

    instance.signedIn("claude");
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toBeNull();
    expect(instance.stillSignedOut("claude")).toBe(false);
    signedOut(instance);
    expect(instance.carriedOn(KAI, "t3", CLAUDE_ON, on("codex", "gpt-6"), { scope: "signed-out" }), "a new sign-out is told again").toEqual([
      { name: "recovery: Claude is signed out, so Codex took over.", nameCode: "chat.notice.failoverSignedOut", nameParams: { from: "Claude", to: "Codex" }, ok: true },
      { name: "notice: Claude is signed out on the Cloud, so Kai is using Codex meanwhile. Sign in again in Settings → AI to keep using Claude.", ok: true, setup: true },
    ]);
  });

  it("picks no AI by itself for it, so with no backup chosen the AI is tried as usual", () => {
    const { instance } = takeover();
    signedOut(instance);
    expect(instance.backups("kai", CLAUDE_ON, "signed-out")).toEqual([]);
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toBeNull();
  });

  it("lets another sign-in to the same AI stand in when the person chose it, never a signed-out one", () => {
    const work = engine("claude-work", "claudeAgent", ["claude-opus-5-5"]);
    const { instance } = takeover({ engines: () => [CLAUDE, work, CODEX], chosen: () => [on("claude-work", "claude-opus-5-5"), on("codex", "gpt-6")] });
    signedOut(instance);
    expect(instance.backups("kai", CLAUDE_ON, "signed-out")).toEqual([on("claude-work", "claude-opus-5-5"), on("codex", "gpt-6")]);
    expect(instance.backups("kai", on("codex", "gpt-6")), "and no limit's backup is an AI known to be signed out").not.toContainEqual(on("claude", "claude-opus-5-5"));
  });

  it("is tried again by a new turn an hour on, unless its status still says signed out; a turn that works ends it", () => {
    let status = false;
    const { instance, now } = takeover({ chosen: () => [on("codex", "gpt-6")], signedOutNow: () => status });
    signedOut(instance);
    now.at = NOW + SIGNED_OUT_RECHECK_MS + 1;
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toBeNull();
    expect(instance.stillSignedOut("claude"), "a conversation that moved still waits for it").toBe(true);
    status = true;
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toEqual({ scope: "signed-out" });
    instance.noteRuntimeEvent("rosa", CLAUDE_ON, event("turn.completed", { ok: true }));
    expect(instance.stillSignedOut("claude")).toBe(false);
  });

  it("remembers a sign-out through a restart", () => {
    const dir = freshDir();
    signedOut(takeover({}, dir).instance);
    expect(takeover({ chosen: () => [on("codex", "gpt-6")] }, dir).instance.heldAtStart(KAI, CLAUDE_ON)).toEqual({ scope: "signed-out" });
  });

  it("an account out of credit is no sign-out, even when its AI stops the turn as one", () => {
    const { instance } = takeover({ chosen: () => [on("codex", "gpt-6")] });
    signedOut(instance, "Your Grok account is out of credits. Add credits with Grok, then run it again.");
    expect(instance.stillSignedOut("claude")).toBe(false);
    expect(signedOutStop("auth_required", "Grok is not signed in to your grok.com account")).toBe(true);
    expect(signedOutStop("auth_required", undefined)).toBe(true);
    expect(signedOutStop("auth_required", "Your xAI subscription is inactive")).toBe(false);
    expect(signedOutStop("quota", "Not logged in · Please run /login")).toBe(false);
  });

  it("files one incident a sign-out, and another once it was signed in again", () => {
    const { instance } = takeover();
    signedOut(instance);
    expect(instance.firstIncident("kai", CLAUDE_ON, "signed-out")).toBe(true);
    expect(instance.firstIncident("kai", CLAUDE_ON, "signed-out")).toBe(false);
    instance.signedIn("claude");
    expect(instance.firstIncident("kai", CLAUDE_ON, "signed-out")).toBe(true);
  });
});

describe("an AI whose provider is failing", () => {
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    ({ eventId: "e", provider: "claudeAgent", createdAt: new Date(NOW).toISOString(), threadId: "t1", type, ...extra }) as RuntimeEvent;
  const CLAUDE_ON = on("claude", "claude-opus-5-5"), CODEX_ON = on("codex", "gpt-6");
  const fails = (instance: ReturnType<typeof takeover>["instance"], selection = CLAUDE_ON, said = "Claude is overloaded right now (HTTP 529). This is usually temporary, so try again in a few minutes.") => {
    instance.noteRuntimeEvent("kai", selection, event("turn.started"));
    instance.noteRuntimeEvent("kai", selection, event("runtime.error", { message: said }));
    instance.noteRuntimeEvent("kai", selection, event("turn.completed", { ok: false, stopReason: "error" }));
  };
  const works = (instance: ReturnType<typeof takeover>["instance"]) => {
    instance.noteRuntimeEvent("kai", CLAUDE_ON, event("turn.started"));
    instance.noteRuntimeEvent("kai", CLAUDE_ON, event("turn.completed", { ok: true }));
  };

  it.each([
    ["Claude is overloaded right now (HTTP 529).", true],
    ["API Error: 500 Internal server error", true],
    ["Codex had a temporary server problem (HTTP 503). Try again in a few minutes.", true],
    ["read ECONNRESET", true],
    ["TypeError: fetch failed", false],
    ["getaddrinfo EAI_AGAIN api.example.com", false],
    ["Claude hit a rate limit (HTTP 429). Wait a minute, then run it again.", false],
    ["You've hit your weekly limit", false],
    ["Invalid API key (HTTP 401)", false],
    ["the reply was cut after 512 tokens", false],
    ["Request timed out", false],
  ])("reads %j as an outage: %s", (said, outage) => {
    expect(outageStop("error", said)).toBe(outage);
    expect(outageStop("tool_error", said), "never a failed tool call").toBe(false);
  });

  it("starts new turns on the backup for a few minutes, says so in the conversation only, and longer when it fails again", () => {
    const { instance, told, record, now } = takeover({ chosen: () => [CODEX_ON] });
    fails(instance);
    expect(instance.heldAtStart(KAI, CLAUDE_ON)).toEqual({ scope: "outage" });
    expect(instance.canCarry(CLAUDE_ON, CLAUDE_ON)).toBe(false);
    expect(instance.carriedOn(KAI, "t2", CLAUDE_ON, CODEX_ON, { scope: "outage" })).toEqual([
      { name: "recovery: Claude is having problems, so Codex took over.", nameCode: "chat.notice.failoverOutage", nameParams: { from: "Claude", to: "Codex" }, ok: true },
    ]);
    expect(told).toEqual([]);
    expect(record.mock.calls.at(-1)![0]).toMatchObject({ threadId: "t2", why: "outage", resetsAt: null });
    fails(instance);
    now.at += OUTAGE_HOLD_MS;
    expect(instance.heldAtStart(KAI, CLAUDE_ON), "failures while it is held add nothing").toBeNull();

    fails(instance);
    now.at += OUTAGE_HOLD_MS;
    expect(instance.outageHeld("claude")).toBe(true);
    now.at += OUTAGE_HOLD_MS;
    expect(instance.outageHeld("claude")).toBe(false);
    for (let i = 0; i < 6; i++) { fails(instance); now.at += OUTAGE_MAX_HOLD_MS; expect(instance.outageHeld("claude")).toBe(false); }

    fails(instance);
    works(instance);
    expect(instance.heldAtStart(KAI, CLAUDE_ON), "a turn that works ends it").toBeNull();
    fails(instance);
    now.at += OUTAGE_HOLD_MS;
    expect(instance.outageHeld("claude"), "and the next wait is short again").toBe(false);
  });

  it("tries its own AI as usual when no backup can take over, and never hands a turn to an AI that is failing too", () => {
    const alone = takeover();
    fails(alone.instance);
    expect(alone.instance.heldAtStart(KAI, CLAUDE_ON, true)).toBeNull();
    const both = takeover({ chosen: () => [CODEX_ON] });
    fails(both.instance);
    fails(both.instance, CODEX_ON);
    expect(both.instance.backups("kai", CLAUDE_ON, "outage")).toEqual([]);
    expect(both.instance.heldAtStart(KAI, CLAUDE_ON)).toBeNull();
  });

  it("goes to the backups chosen for an outage, never another sign-in to the same service", () => {
    const work = engine("claude-work", "claudeAgent", ["claude-opus-5-5"]);
    const { instance } = takeover({ engines: () => [CLAUDE, work, CODEX, GO], chosen: () => [on("opencode", "go-default")], outageChosen: () => [on("claude-work", "claude-opus-5-5"), CODEX_ON] });
    expect(instance.backups("kai", CLAUDE_ON, "outage")).toEqual([CODEX_ON]);
  });
});

it("sends a signed-out AI's turns only to the backups a turn its AI never started would get", () => {
  const event = (type: string, extra: Record<string, unknown> = {}) =>
    ({ eventId: "e", provider: "claudeAgent", createdAt: new Date(NOW).toISOString(), threadId: "t1", type, ...extra }) as RuntimeEvent;
  let startup: ModelSelection[] = [];
  const { instance } = takeover({ chosen: () => [on("opencode", "go-default")], signedOutChosen: () => startup });
  instance.noteRuntimeEvent("kai", on("claude", "claude-opus-5-5"), event("turn.completed", { ok: false, stopReason: "auth_required" }));
  expect(instance.backups("kai", on("claude", "claude-opus-5-5"), "signed-out"), "Automatic recovery off and no list of the bot's own").toEqual([]);
  expect(instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toBeNull();
  expect(instance.backups("kai", on("codex", "gpt-6")), "a usage limit's backups stay its own").toEqual([on("opencode", "go-default")]);
  startup = [on("codex", "gpt-6")];
  expect(instance.heldAtStart(KAI, on("claude", "claude-opus-5-5"))).toEqual({ scope: "signed-out" });
});

describe("rotating accounts of one service", () => {
  const plan = { access: "subscription" } as const, MAIN = { ...CLAUDE, ...plan };
  const TWO = engine("claude-two", "claudeAgent", ["claude-sonnet-5", "claude-opus-5-5"], plan), THREE = engine("claude-three", "claudeAgent", ["claude-haiku-5-5"], plan);
  const own = on("claude", "claude-opus-5-5"), engines = () => [MAIN, CODEX, TWO, THREE], chosen = () => [on("codex", "gpt-6")];

  it("moves a limited conversation to the other accounts first, on the same model where they offer it", () => {
    const { instance } = takeover({ engines, chosen, rotates: () => true });
    for (const scope of ["engine", "model", "credits"] as const) {
      expect(instance.backups("kai", own, scope).filter((backup) => backup.instanceId !== "claude"), scope)
        .toEqual([own.model, "claude-haiku-5-5", "gpt-6"].map((model, at) => on(["claude-two", "claude-three", "codex"][at]!, model)));
    }
    expect(instance.limitBackupAllowed(CLAUDE, TWO)).toBe(true);
  });

  it("does not while it is off, nor for a sign-out, an outage or the AI pool", () => {
    const off = takeover({ engines, chosen }).instance, rotating = takeover({ engines, chosen, rotates: () => true }).instance;
    expect(off.backups("kai", own)).toEqual(chosen());
    expect(off.limitBackupAllowed(CLAUDE, TWO)).toBe(false);
    expect(rotating.backups("kai", own, "signed-out")).toEqual(chosen());
    expect(rotating.backups("kai", own, "outage")).toEqual(chosen());
    expect(rotating.canCarry(own, on("claude-two", "claude-opus-5-5"))).toBe(false);
  });

  it("skips an account that is limited, signed out or bills each use, and never starts from a key", () => {
    const configs = () => ({ "claude-three": { access: "api" } }) as unknown as InstanceConfigMap;
    const limited = takeover({ engines, chosen, configs, rotates: () => true, blockedUntil: (id) => (id === "claude-two" ? NOW + HOUR : null) }).instance;
    expect(limited.backups("kai", own)).toEqual(chosen());
    expect(limited.backups("kai", on("claude-three", "claude-haiku-5-5"))).toEqual(chosen());
    const out = takeover({ engines, chosen, configs, rotates: () => true }).instance;
    out.noteSignedOut("claude-two");
    expect(out.backups("kai", own)).toEqual(chosen());
  });
});

describe("where a turn can end up", () => {
  const plan = { access: "subscription" } as const, effort = (...effortLevels: string[]) => ({ capabilities: { ...TOOLS, effortLevels } }) as Partial<TakeoverEngine>;
  const MAIN = { ...CLAUDE, ...plan, ...effort("high", "max") }, TWO = engine("claude-two", "claudeAgent", ["claude-opus-5-5"], { ...plan, ...effort("high", "max") });
  const DEEP = engine("codex", "codex", ["gpt-6"], effort("high")), PLAIN = engine("opencode", "opencode", ["go-default"], effort("high", "max"));
  const own: ModelSelection = { ...on("claude", "claude-opus-5-5"), effort: "max" };
  const chosen = () => [on("codex", "gpt-6"), on("opencode", "go-default")];

  it("names every AI that each takeover in a row can pick, with the effort it gets there, also one that is limited now", () => {
    const { instance } = takeover({ engines: () => [MAIN, TWO, DEEP, PLAIN], chosen, rotates: () => true });
    const reached = instance.destinations("kai", own);
    expect(reached).toContainEqual({ ...own, instanceId: "claude-two" });
    let left = [own];
    for (let step = 0; step < 4; step += 1) {
      left = left.flatMap((from) => (["engine", "model", "credits", "signed-out", "outage"] as const).flatMap((scope) => instance.backups("kai", from, scope)));
      for (const next of left) expect(reached).toContainEqual(next);
      left = left.filter((one, at) => left.findIndex((other) => JSON.stringify(other) === JSON.stringify(one)) === at);
    }
    const blocked = takeover({ engines: () => [MAIN, TWO, DEEP, PLAIN], chosen, rotates: () => true, blockedUntil: () => NOW + HOUR }).instance;
    expect(blocked.backups("kai", own)).toEqual([]);
    expect(blocked.destinations("kai", own)).toEqual(reached);
  });

  it("leaves out another account of the service until the person agreed to rotate", () => {
    const { instance } = takeover({ engines: () => [MAIN, TWO, DEEP], chosen });
    expect(instance.destinations("kai", own).map((one) => one.instanceId)).not.toContain("claude-two");
  });
});

describe("rotating accounts keeps to the person's own plans", () => {
  const plan = { access: "subscription" } as const, MAIN = { ...CLAUDE, ...plan };
  it.each([
    ["a custom endpoint", { access: "custom" }, undefined],
    ["an account with a stored key", { ...plan, snapshot: { state: "available", authenticated: true, billing: "metered" } }, undefined],
    ["an AI of the company", plan, "claude-other"],
  ] as const)("never moves a conversation to or from %s", (_what, extra, company) => {
    const OTHER = engine("claude-other", "claudeAgent", ["claude-opus-5-5"], extra), chosen = () => [on("codex", "gpt-6")];
    const { instance } = takeover({ engines: () => [MAIN, CODEX, OTHER], chosen, rotates: () => true, context: { company: (id) => id === company } });
    for (const [from, to] of [[MAIN, OTHER], [OTHER, MAIN]] as const) {
      expect(instance.backups("kai", on(from.instanceId, "claude-opus-5-5"))).toEqual(chosen());
      expect(instance.limitBackupAllowed(from, to)).toBe(false);
    }
    const asked = takeover({ engines: () => [MAIN, CODEX, OTHER], chosen: () => [on("claude-other", "claude-opus-5-5")], rotates: () => true, context: { company: (id) => id === company } });
    expect(asked.instance.backups("kai", on("claude", "claude-opus-5-5")), "as while rotation is off").toEqual([]);
  });
});

describe("canCarry", () => {
  it("allows another AI, and refuses another plan sign-in of the same subscription", () => {
    const otherClaude = engine("claude-two", "claudeAgent", ["claude-opus-5-5"]);
    const { instance } = takeover({ engines: () => [CLAUDE, CODEX, otherClaude] });
    expect(instance.canCarry(on("claude", "claude-opus-5-5"), on("codex", "gpt-6"))).toBe(true);
    expect(instance.canCarry(on("claude", "claude-opus-5-5"), on("claude-two", "claude-opus-5-5"))).toBe(false);
  });

  it("allows a second sign-in of the same AI that bills each use", () => {
    const apiClaude = engine("claude-api", "claudeAgent", ["claude-opus-5-5"], { access: "api" });
    const keyed = { "claude-api": { access: "api" } } as unknown as InstanceConfigMap;
    expect(takeover({ engines: () => [CLAUDE, apiClaude], configs: () => keyed }).instance.canCarry(on("claude", "claude-opus-5-5"), on("claude-api", "claude-opus-5-5"))).toBe(true);
  });

  it("lets a key that bills each use hand the conversation back to the plan, but never one plan to another", () => {
    const apiClaude = engine("claude-api", "claudeAgent", ["claude-opus-5-5"], { access: "api" });
    const otherClaude = engine("claude-two", "claudeAgent", ["claude-opus-5-5"]);
    const keyed = { "claude-api": { access: "api" } } as unknown as InstanceConfigMap;
    const { instance } = takeover({ engines: () => [CLAUDE, apiClaude, otherClaude], configs: () => keyed, chosen: () => [on("claude", "claude-opus-5-5")] });
    expect(instance.canCarry(on("claude-api", "claude-opus-5-5"), on("claude", "claude-opus-5-5"))).toBe(true);
    expect(instance.canCarry(on("claude-two", "claude-opus-5-5"), on("claude", "claude-opus-5-5"))).toBe(false);
    expect(instance.backups("kai", on("claude-api", "claude-opus-5-5")), "a limit backup keeps the old rule").toEqual([]);
  });

  it("refuses a blocked AI, an unknown AI and an unknown model", () => {
    const { instance } = takeover({ blockedUntil: (id) => (id === "codex" ? NOW + HOUR : null) });
    expect(instance.canCarry(on("claude", "claude-opus-5-5"), on("codex", "gpt-6"))).toBe(false);
    expect(instance.canCarry(on("claude", "claude-opus-5-5"), on("opencode", "nope"))).toBe(false);
    expect(instance.canCarry(on("gone", "x"), on("codex", "gpt-6"))).toBe(false);
  });

  it("keeps a conversation on its own AI unless that AI is blocked, held or signed out", () => {
    const own = on("claude", "claude-opus-5-5");
    const unready = engine("claude", "claudeAgent", ["claude-opus-5-5"], { snapshot: { state: "unavailable", reason: "not read yet" } });
    expect(takeover({ engines: () => [unready, CODEX] }).instance.canCarry(own, own)).toBe(true);
    expect(takeover({ engines: () => [CODEX] }).instance.canCarry(own, own)).toBe(true);
    expect(takeover({ blockedUntil: (id) => (id === "claude" ? NOW + HOUR : null) }).instance.canCarry(own, own)).toBe(false);
    const held = takeover();
    held.instance.holdModel(own, "model");
    expect(held.instance.canCarry(own, own)).toBe(false);
    const out = takeover();
    out.instance.noteSignedOut("claude");
    expect(out.instance.canCarry(own, own)).toBe(false);
    expect(out.instance.canCarry(own, on("claude", "claude-sonnet-5"))).toBe(false);
  });

  it("hands the AI a conversation leaves to the chosen list", () => {
    const chosen = vi.fn(() => [on("codex", "gpt-6")]);
    const { instance } = takeover({ chosen });
    instance.backups("kai", on("claude", "claude-opus-5-5"));
    expect(chosen).toHaveBeenCalledWith("kai", on("claude", "claude-opus-5-5"));
  });
});
