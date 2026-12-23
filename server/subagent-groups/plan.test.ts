import { describe, expect, it, vi } from "vitest";

import { ProviderRegistry } from "../harness/registry.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { BINDING } from "../testing/provider-binding.ts";
import { planGroup, providerProblem, startProblem, subagentEngines, type GroupAuthority, type SubagentEngine } from "./plan.ts";

const engine = (instanceId: string, driverKind: string, models: string[], more: Partial<SubagentEngine> = {}): SubagentEngine => ({
  instanceId, driverKind, displayName: instanceId, enabled: true, snapshot: { state: "available", authenticated: true },
  models: { default: models[0]!, options: models.map((id) => ({ id, label: id.toUpperCase() })) }, endsSession: true, ...more,
});
const claude = engine("claude", "claudeAgent", ["opus", "sonnet"], { guestTurns: "confined", capabilities: { effortLevels: ["low", "high"] } });
const codex = engine("codex", "codex", ["gpt"], { guestTurns: "confined" });
const deepseek = engine("deepseek", "deepseekAgent", ["ds-chat"], {
  capabilities: { modelVariants: true }, models: { default: "ds-chat", options: [{ id: "ds-chat", label: "Chat", variants: [{ id: "thinking", label: "Thinking" }] }] },
});
const endpoint = engine("endpoint", "openai-compat", ["llama"], { access: "custom", guestTurns: "confined", snapshot: { state: "available", authenticated: false } });
const engines = [claude, codex, deepseek, endpoint];

const everything: GroupAuthority = { models: engines.map(({ instanceId }) => ({ instanceId })), approvalMode: "full", mayWrite: true };
const task = (id: string, models: unknown[], more: Record<string, unknown> = {}) => ({ id, title: id, instructions: "Do it.", job: "research", models, ...more });
const writer = (id: string, models: unknown[], more: Record<string, unknown> = {}) => task(id, models, { job: "write", writes: [id], ...more });
const plan = (tasks: unknown[], authority: Partial<GroupAuthority> = {}, list: SubagentEngine[] = engines) => planGroup({ tasks }, list, { ...everything, ...authority });
const reasons = (result: ReturnType<typeof planGroup>) => result.ok ? [] : result.problems.flatMap((problem) => problem.code === "no_model" ? problem.refused.map(({ reason }) => reason) : [problem.code]);

describe("a group's models", () => {
  it("settles a group of different providers, in the proposal's order", () => {
    const result = plan([
      task("review", [{ provider: "claude", model: "opus", effort: "high" }], { job: "review", after: ["api", "form"] }),
      writer("api", [{ provider: "codex", model: "gpt" }]),
      writer("form", [{ provider: "deepseek", model: "ds-chat", variant: "thinking" }], { approvalMode: "full" }),
      task("notes", [{ provider: "endpoint", model: "llama" }]),
    ]);
    expect(result.ok && result.tasks.map(({ id, access, approvalMode, selection, skipped }) => ({ id, access, approvalMode, selection, skipped }))).toEqual([
      { id: "review", access: "read", approvalMode: "ask", selection: { instanceId: "claude", model: "opus", effort: "high" }, skipped: [] },
      { id: "api", access: "write", approvalMode: "full", selection: { instanceId: "codex", model: "gpt" }, skipped: [] },
      { id: "form", access: "write", approvalMode: "full", selection: { instanceId: "deepseek", model: "ds-chat", variant: "thinking" }, skipped: [] },
      { id: "notes", access: "none", approvalMode: "ask", selection: { instanceId: "endpoint", model: "llama" }, skipped: [] },
    ]);
  });

  it("refuses an explicit choice that cannot run and names why, for every task at once", () => {
    const list = [
      { ...claude, snapshot: { state: "available" as const, authenticated: false } }, { ...codex, snapshot: { state: "unavailable" as const, reason: "no CLI" } },
      { ...deepseek, enabled: false }, engine("other", "claudeAgent", ["blocked", "new"], { models: { default: "", options: [{ id: "blocked", label: "", orgBlocked: true }, { id: "new", label: "", needsCliUpdate: "3.0.0" }] } }),
    ];
    const result = plan([
      writer("a", [{ provider: "claude", model: "opus" }]), writer("b", [{ provider: "codex", model: "gpt" }]), writer("c", [{ provider: "deepseek", model: "ds-chat" }]),
      writer("d", [{ provider: "other", model: "blocked" }, { provider: "other", model: "new" }]), writer("e", [{ provider: "gone", model: "x" }, { provider: "claude", model: "x" }]),
    ], { models: list.map(({ instanceId }) => ({ instanceId })) }, list);
    expect(reasons(result)).toEqual(["signed_out", "unavailable", "unavailable", "model_blocked", "cli_update_needed", "unknown_provider", "model_not_offered"]);
  });

  it("moves to the next approved choice and says which it skipped", () => {
    const list = [{ ...claude, snapshot: { state: "available" as const, authenticated: false } }, codex];
    const result = plan([writer("a", [{ provider: "claude", model: "opus" }, { provider: "codex", model: "gpt" }])], {}, list);
    expect(result.ok && result.tasks[0]).toMatchObject({ selection: { instanceId: "codex", model: "gpt" }, skipped: [{ choice: { provider: "claude", model: "opus" }, reason: "signed_out" }] });
  });

  it("refuses efforts and variants the provider does not have", () => {
    expect(reasons(plan([
      writer("a", [{ provider: "claude", model: "opus", effort: "max" }]), writer("b", [{ provider: "claude", model: "opus", variant: "thinking" }]),
      writer("c", [{ provider: "deepseek", model: "ds-chat", variant: "nope" }]),
    ]))).toEqual(["effort_unsupported", "variant_unsupported", "variant_unsupported"]);
  });
});

describe("a choice without one meaning", () => {
  const second = engine("claude-2", "claudeAgent", ["opus"], { displayName: "Work" });
  const third = engine("claude-3", "claudeAgent", ["haiku"], { displayName: "work" });
  const list = [claude, second, third];
  const authority = { models: list.map(({ instanceId }) => ({ instanceId })) };

  it("finds a provider by its id or name and a model by its label", () => {
    const result = plan([writer("a", [{ model: "Haiku" }]), writer("b", [{ provider: "claude-2", model: "OPUS" }])], authority, list);
    expect(result.ok && result.tasks.map(({ selection }) => selection)).toEqual([{ instanceId: "claude-3", model: "haiku" }, { instanceId: "claude-2", model: "opus" }]);
  });

  it("refuses it even when a later choice would run, or only one of the accounts is usable", () => {
    const sleeping = { ...second, snapshot: { state: "unavailable" as const } };
    const result = plan([writer("a", [{ model: "opus" }, { provider: "claude", model: "opus" }])], authority, [claude, sleeping]);
    expect(result).toMatchObject({ ok: false, problems: [{ refused: [{ reason: "ambiguous", matches: [{ instanceId: "claude" }, { instanceId: "claude-2" }] }] }] });
    expect(reasons(plan([writer("a", [{ provider: "Work", model: "haiku" }])], authority, list))).toEqual(["ambiguous"]);
  });
});

describe("what the person allows", () => {
  it("allows nothing by default and nothing the grant does not name", () => {
    const ask = [writer("a", [{ provider: "claude", model: "opus", effort: "high" }])];
    expect(reasons(plan(ask, { models: [] }))).toEqual(["not_approved"]);
    expect(reasons(plan(ask, { models: [{ instanceId: "claude", model: "sonnet" }] }))).toEqual(["not_approved"]);
    expect(reasons(plan(ask, { models: [{ instanceId: "claude", model: "opus", effort: "low" }] }))).toEqual(["not_approved"]);
    expect(plan(ask, { models: [{ instanceId: "claude", model: "opus", effort: "high" }] }).ok).toBe(true);
  });

  it("refuses a proposal that names an unapproved provider, whatever else it offers", () => {
    const models = [{ provider: "codex", model: "gpt" }, { provider: "claude", model: "opus" }];
    expect(reasons(plan([writer("a", models)], { models: [{ instanceId: "codex" }] }))).toEqual(["not_approved"]);
    expect(reasons(plan([writer("a", [{ provider: "claude", model: "unlisted" }, models[0]])], { models: [{ instanceId: "codex" }] }))).toEqual(["not_approved"]);
  });

  it("never plans a task on a provider or model that the policy refuses", () => {
    const refusal = ({ driverKind }: { driverKind: string }) => driverKind === "codex" ? "Not on this computer." : undefined;
    expect(plan([writer("a", [{ provider: "codex", model: "gpt" }])], { refusal })).toMatchObject({ problems: [{ refused: [{ reason: "denied_by_policy", detail: "Not on this computer." }] }] });
    expect(reasons(plan([writer("a", [{ provider: "claude", model: "opus" }])], { allows: ({ model }) => model !== "opus" }))).toEqual(["denied_by_policy"]);
  });

  it("keeps every child within the chat's level", () => {
    const ask = (more: Record<string, unknown>) => [writer("a", [{ provider: "codex", model: "gpt" }], more)];
    expect(plan(ask({ approvalMode: "full" }), { approvalMode: "ask" })).toMatchObject({ problems: [{ code: "level_not_allowed", approvalMode: "full" }] });
    expect(plan(ask({ approvalMode: "ask" }), { approvalMode: "custom" })).toMatchObject({ problems: [{ code: "level_not_allowed" }] });
    expect(reasons(plan(ask({}), { approvalMode: "edits" }))).toEqual(["level_unsupported"]);
    expect(reasons(plan([task("a", [{ provider: "claude", model: "opus" }], { approvalMode: "full" })]))).toEqual(["level_not_allowed"]);
  });
});

describe("what a provider can hold a task to", () => {
  it("lets a writer run below Full access only on an engine that asks at that level", () => {
    const pi = engine("pi", "piAgent", ["m"]), antigravity = engine("antigravity", "antigravityAgent", ["m"]), unknown = engine("unknown", "newKind", ["m"]);
    const list = [pi, antigravity, unknown, codex];
    const authority = { models: list.map(({ instanceId }) => ({ instanceId })) };
    const asked = [writer("a", [{ provider: "pi", model: "m" }]), writer("b", [{ provider: "antigravity", model: "m" }])];
    for (const approvalMode of ["ask", "auto"] as const) expect(reasons(plan(asked, { ...authority, approvalMode }, list))).toEqual(["level_unsupported", "level_unsupported"]);
    expect(plan(asked, authority, list).ok).toBe(true);
    expect(reasons(plan([writer("a", [{ provider: "unknown", model: "m" }])], authority, list))).toEqual(["access_unsupported"]);
    expect(plan([writer("a", [{ provider: "codex", model: "gpt" }])], { ...authority, approvalMode: "ask" }, list).ok).toBe(true);
  });

  it("gives a task that writes only to an engine whose processes it can end", () => {
    const asked = [writer("a", [{ provider: "codex", model: "gpt" }])];
    for (const endsSession of [false, undefined]) expect(reasons(plan(asked, {}, [{ ...codex, endsSession }]))).toEqual(["access_unsupported"]);
  });

  it("plans no writer on OpenCode in the Mac App Store app, where it is a chat without tools", () => {
    const authority = { models: [{ instanceId: "opencode" }] };
    const planned = () => plan([writer("a", [{ provider: "opencode", model: "m" }], { approvalMode: "full" })], authority, [engine("opencode", "opencodeGo", ["m"])]);
    expect(planned().ok).toBe(true);
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    try { expect(reasons(planned())).toEqual(["access_unsupported"]); } finally { vi.unstubAllEnvs(); }
  });

  it("gives a task that must not write only to an engine that runs without a shell", () => {
    expect(reasons(plan([
      task("a", [{ provider: "deepseek", model: "ds-chat" }]), task("b", [{ provider: "codex", model: "gpt" }], { access: "read" }),
      task("c", [{ provider: "endpoint", model: "llama" }], { job: "review" }), writer("d", [{ provider: "endpoint", model: "llama" }]),
    ]))).toEqual(["access_unsupported", "access_unsupported", "access_unsupported", "access_unsupported"]);
  });

  it("reads the providers from the registry, a broken one included", async () => {
    const claudeLike = makeFakeDriver({ kind: "claudeAgent" });
    const registry = new ProviderRegistry([claudeLike.driver]);
    await registry.load({ main: { driver: "claudeAgent" }, later: { driver: "from-the-future" } });
    const capabilities = registry.get("main")!.adapter.capabilities;
    const authority = { models: [{ instanceId: "main" }, { instanceId: "later" }] };
    const asked = [task("a", [{ provider: "main", model: "claudeAgent-1" }]), task("b", [{ provider: "later", model: "x" }])];
    expect(reasons(plan(asked, authority, subagentEngines(await registry.describe(), registry)))).toEqual(["access_unsupported", "unavailable"]);
    Object.assign(capabilities, { guestTurns: "confined" });
    expect(reasons(plan(asked.slice(0, 1), authority, subagentEngines(await registry.describe(), registry)))).toEqual(["account_unknown"]);
    Object.assign(registry.get("main")!, { identity: async () => null });
    expect(plan(asked.slice(0, 1), authority, subagentEngines(await registry.describe(), registry)).ok).toBe(true);
    const ends = async () => subagentEngines(await registry.describe(), registry).map(({ endsSession }) => endsSession);
    expect(await ends()).toEqual([false, false]);
    Object.assign(registry.get("main")!.adapter, { endSession: async () => true });
    expect(await ends()).toEqual([true, false]);
  });
});

describe("a task that starts long after its approval", () => {
  const approved = plan([writer("api", [{ provider: "claude", model: "opus" }], { approvalMode: "auto" })]);
  const api = approved.ok ? approved.tasks[0]! : undefined;

  it("still starts while nothing changed, and not above the level that its chat has now", () => {
    expect(startProblem(api!, engines, everything)).toBeNull();
    expect(startProblem(api!, engines, { ...everything, approvalMode: "ask" })).toEqual({ reason: "level_not_allowed" });
  });
});

it("plans and starts no task that changes files where the chat may not", () => {
  const raw = [writer("w", [{ provider: "codex", model: "gpt" }], { approvalMode: "full" })];
  const made = plan(raw);
  if (!made.ok) throw new Error("no plan");
  expect(plan(raw, { mayWrite: false })).toEqual({ ok: false, problems: [{ code: "writes_not_allowed", taskId: "w" }] });
  expect(startProblem(made.tasks[0]!, engines, { ...everything, mayWrite: false })).toEqual({ reason: "writes_not_allowed" });
});

it("skips a provider that cannot name its account, for one that can", () => {
  const result = plan([task("a", [{ provider: "claude", model: "opus" }, { provider: "codex", model: "gpt" }])], {}, [{ ...claude, namesAccount: false }, codex]);
  expect(result).toMatchObject({ ok: true, tasks: [{ selection: { instanceId: "codex" }, skipped: [{ reason: "account_unknown" }] }] });
});

it("takes a provider for the approved one only while its endpoint and its account are both the same", () => {
  const made = plan([task("a", [{ provider: "claude", model: "opus" }])]);
  if (!made.ok) throw new Error("no plan");
  const approved = { ...made.tasks[0]!, provider: BINDING };
  expect(providerProblem(approved, { ...BINDING })).toBeNull();
  expect(providerProblem(approved, { ...BINDING, endpoint: BINDING.account })).toEqual({ reason: "endpoint_changed" });
  expect(providerProblem(approved, { ...BINDING, account: BINDING.endpoint })).toEqual({ reason: "account_changed" });
  expect(providerProblem(approved, undefined)).toEqual({ reason: "account_unknown" });
});
