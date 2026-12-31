import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "../retry.ts";
import type { AcpModelCatalog } from "./model-catalog.ts";
import { pickSessionModel, SessionModelControls } from "./session-model-controls.ts";

const thought = (value = "low") => ({ id: "thought_level", type: "select", category: "thought_level", currentValue: value,
  options: [{ value: "low", name: "Low" }, { value: "max", name: "Max" }] });
const modern = (model: string) => ({ configOptions: [
  { id: "model", type: "select", currentValue: model, options: [{ value: "one", name: "One" }, { value: "two", name: "Two" }] }, thought(),
] });
const legacy = (model: string) => ({ models: { currentModelId: model, availableModels: [{ modelId: "one", name: "One" }, { modelId: "two", name: "Two" }] }, configOptions: [thought()] });

function fixture(model = "two") {
  let state: any;
  const report = vi.fn();
  const controls = new SessionModelControls({
    selection: { configId: "model", agentDefault: "agent-default", allowLegacy: true }, variants: true,
    displayName: "Custom ACP", model: () => model, reportedModel: () => model,
    state: () => state, store: (value) => { state = value; }, report,
  });
  return { controls, report, state: () => state };
}

describe("ACP session model controls", () => {
  it("keeps a confirmed notification when the modern setter replies with an empty acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(modern("one"), true);
    const request = vi.fn(async (_method, _params, _timeout, receive) => { controls.receive(modern("two")); receive({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(request).toHaveBeenCalledWith("session/set_config_option", { sessionId: "s", configId: "model", value: "two" }, 100, expect.any(Function));
    expect(controls.variant("max").options).toHaveLength(2);
  });

  it("rejects a modern acknowledgement that never confirms the requested model", async () => {
    const { controls } = fixture();
    controls.receive(modern("one"), true);
    await expect(controls.select(async () => ({}), "s", 100)).rejects.toThrow("did not switch to two");
  });

  it("accepts a legacy model response with model-specific thought options and preserves the model on thought updates", async () => {
    const { controls, state } = fixture();
    controls.receive(legacy("one"), true);
    await expect(controls.select(async (_method, _params, _timeout, receive) => { const result = legacy("two"); receive?.(result); return result; }, "s", 100)).resolves.toBe("two");
    controls.receive({ configOptions: [thought("max")] });
    expect(controls.modelOf(state())).toBe("two");
    expect(controls.variant("max").currentValue).toBe("max");
  });

  it("accepts a legacy fresh notification followed by an empty acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(legacy("one"), true);
    const request = vi.fn(async (_method, _params, _timeout, receive) => { controls.receive(legacy("two")); receive({}); return {}; });
    await expect(controls.select(request, "s", 100)).resolves.toBe("two");
    expect(request).toHaveBeenCalledWith("session/set_model", { sessionId: "s", modelId: "two" }, 100, expect.any(Function));
    expect(controls.variant("max").options).toHaveLength(2);
  });

  it("does not carry the previous model's thoughts across an empty legacy setter acknowledgement", async () => {
    const { controls } = fixture();
    controls.receive(legacy("one"), true);
    await expect(controls.select(async (_method, _params, _timeout, receive) => { receive?.({}); return {}; }, "s", 100)).resolves.toBe("two");
    expect(() => controls.variant("max")).toThrow("does not advertise variant");
  });

  it("preserves agent-default without issuing a model setter, including agents with no catalog", async () => {
    const { controls } = fixture("agent-default");
    controls.receive({}, true);
    const request = vi.fn();
    await expect(controls.select(request, "s", 100)).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(controls.usesAgentDefault()).toBe(true);
  });

  it.each([modern, legacy])("does not overwrite a newer notification with an earlier model-set response", async (stateFor) => {
    const { controls } = fixture();
    controls.receive(stateFor("one"), true);
    const request = async (_method: string, _params: unknown, _timeout: number, receive?: (result: unknown) => void) => {
      const response = stateFor("two");
      receive?.(response);
      controls.receive(stateFor("one"));
      return response;
    };
    await expect(controls.select(request, "s", 100)).rejects.toThrow("did not switch to two");
  });

  it("accepts an unset currentValue only for an id the driver names", async () => {
    let state: any;
    const modelOption = (currentValue?: string) => ({ configOptions: [{ id: "model", type: "select", ...(currentValue === undefined ? {} : { currentValue }),
      options: [{ value: "auto", name: "Auto" }, { value: "one", name: "One" }] }] });
    const controlsFor = (model: string) => new SessionModelControls({
      selection: { configId: "model", unsetIds: ["auto"] }, variants: false, displayName: "GitHub Copilot",
      model: () => model, reportedModel: () => model, state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const unset = modelOption();
    controlsFor("auto").receive(modelOption("one"), true);
    await expect(controlsFor("auto").select(async (_method, _params, _timeout, receive) => { receive?.(unset); return unset; }, "s", 100)).resolves.toBe("auto");
    expect(controlsFor("auto").confirms("auto")).toBe(true);
    expect(controlsFor("one").confirms("one")).toBe(false);
    controlsFor("one").receive(modelOption("one"), true);
    await expect(controlsFor("auto").select(async (_method, _params, _timeout, receive) => { receive?.(modelOption("one")); return modelOption("one"); }, "s", 100)).rejects.toThrow("did not switch to auto (still one)");
    controlsFor("one").receive(modelOption(), true);
    await expect(controlsFor("one").select(async () => ({}), "s", 100)).rejects.toThrow("did not switch to one (still unknown)");
  });

  it("clears the previous native session's settings when a new session has none", () => {
    const { controls, state } = fixture();
    controls.receive(modern("two"), true);
    controls.receive({}, true);
    expect(controls.modelOf(state())).toBeNull();
    expect(() => controls.variant("low")).toThrow("does not advertise variant");
  });
});

describe("picking the session model before the setter runs", () => {
  const catalog = { default: "one", options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }] };
  const pick = (support: Parameters<typeof pickSessionModel>[0], model: string | undefined, session: any = { sessionConfigResult: modern("one") }, { exactModel = false, first = "one", confirmed = true } = {}) =>
    pickSessionModel(support, { configId: "model", session, requested: { threadId: "t", text: "hi", model, exactModel }, turn: { threadId: "t", text: "hi", model, exactModel },
      variant: undefined, reportedModel: model, catalog: { ...catalog, default: first }, confirmed, launchedThisTurn: true });

  it("maps a legacy pick onto the live catalog before the stale and fallback checks", () => {
    const normalizeSessionSelection = vi.fn((turn, offered: readonly string[]) => offered.includes("two") ? { ...turn, model: "two", variant: "max" } : turn);
    const picked = pick({ displayName: "Agent", normalizeSessionSelection, fallbackModel: () => "one" }, "two-max");
    expect(normalizeSessionSelection).toHaveBeenCalledWith(expect.objectContaining({ model: "two-max" }), ["one", "two"]);
    expect(picked).toMatchObject({ turn: { model: "two", variant: "max" }, variant: "max", reportedModel: "two-max", staleProcess: false, notice: null });
  });

  it("falls back to the driver's pick with one notice per session for a model the session no longer offers", () => {
    const session = { sessionConfigResult: modern("one") };
    const support = { displayName: "Agent", fallbackModel: () => "one" };
    expect(pick(support, "retired", session)).toMatchObject({ turn: { model: "one" }, reportedModel: "one", notice: expect.stringContaining("no longer offers retired") });
    expect(pick(support, "retired", session)).toMatchObject({ turn: { model: "one" }, notice: null });
    expect(pick({ displayName: "Agent" }, "retired", session)).toMatchObject({ turn: { model: "retired" }, notice: null });
  });

  it("ends a run that nobody watches instead of moving it to another model", () => {
    const support = { displayName: "Agent", fallbackModel: () => "one" };
    expect(() => pick(support, "retired", undefined, { exactModel: true })).toThrow("does not offer retired, so this run did not start");
    expect(pick(support, "two", undefined, { exactModel: true })).toMatchObject({ turn: { model: "two" }, notice: null });
    for (const none of [undefined, ""]) expect(pick(support, none, undefined, { exactModel: true })).toMatchObject({ turn: { model: "one" } });
  });

  it.each([undefined, ""])("tells once that a bot without a chosen model left the first one of Seira's list (%j)", (none) => {
    const session = { sessionConfigResult: modern("one") }, support = { displayName: "Agent", fallbackModel: () => "one", selectModel: { late: true as const } };
    expect(pick(support, none, session, { first: "gone" })).toMatchObject({ turn: { model: "one" }, notice: expect.stringContaining("no longer offers gone, so this conversation uses one") });
    expect(pick(support, none, session, { first: "gone" })).toMatchObject({ notice: null });
    const quiet = [pick(support, none), pick(support, none, undefined, { first: "gone", confirmed: false }), pick({ ...support, selectModel: {} }, none, undefined, { first: "gone" })];
    expect(quiet.map(({ notice }) => notice)).toEqual([null, null, null]);
  });
});

describe("the wait for a model that the session does not offer yet", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** An agent that knows "one" and "two", and looks for another model for `looksMs` before it refuses it. */
  function wait(wanted: string | undefined, { looksMs = 0, late = true, fresh = true, unconfirmed = false, listed = ["one", "mine"], code = -32602 } = {}) {
    let state: any = modern("one"), known: string[] = [];
    const controls = new SessionModelControls({
      selection: { configId: "model", ...(late ? { late } : {}) }, variants: false, displayName: "Agent", model: () => wanted, reportedModel: () => wanted,
      state: () => state, store: (value) => { state = value; }, report: () => {},
    });
    const refresh = vi.fn(async () => {}), offers = (model: string) => ({ configOptions: [{ id: "model", type: "select", currentValue: model, options: [{ value: model, name: model }] }] });
    const request = vi.fn(async (_method: string, params: any, _timeout: number, receive?: (result: any) => void) => {
      if (looksMs) await new Promise((resolve) => { setTimeout(resolve, looksMs); });
      if (!known.includes(params.value)) throw Object.assign(new Error("model not found"), { code });
      receive?.(offers(params.value));
    });
    const catalog = { models: { default: "mine", options: listed.map((id) => ({ id, label: id })) }, accountModels: null, unconfirmed, refresh } as AcpModelCatalog;
    const ended = controls.awaitModel(request, "s", 100, { catalog, requested: wanted, fresh }).then(() => "goes on", (error: Error) => error);
    /** What has happened to the turn after so many seconds. */
    const after = async (seconds: number) => { await vi.advanceTimersByTimeAsync(seconds * 1_000); return Promise.race([ended, Promise.resolve("waits")]); };
    return { after, request, refresh, state: () => state, learn: (model: string) => { known = [model]; }, tell: (model: string) => controls.receive(offers(model)) };
  }

  it("asks nothing for a model that is there, and nothing of other agents", async () => {
    for (const { after, request } of [wait("two"), wait("mine", { late: false })]) {
      expect(await after(0)).toBe("goes on");
      expect(request).not.toHaveBeenCalled();
    }
  });

  it.each([[undefined, 0.4], ["", 0.4], ["mine", 3]])("goes on once the agent knows the model or names it (%s)", async (wanted, seconds) => {
    const asked = wait(wanted, { looksMs: 5_000 });
    expect(await asked.after(30)).toBe("waits");
    asked.learn("mine");
    expect(await asked.after(6)).toBe("goes on");
    expect(asked.state()).toMatchObject({ configOptions: [{ currentValue: "mine" }] });
    const told = wait(wanted);
    expect(await told.after(seconds)).toBe("waits");
    told.tell("mine");
    expect(await told.after(1)).toBe("goes on");
  });

  it("goes on at once for a model that neither the agent nor Seira's list has", async () => {
    expect(await wait("retired").after(0)).toBe("goes on");
    expect(await wait("mine", { fresh: false }).after(0)).toBe("goes on");
  });

  it.each([["mine", false], ["retired", true]])("ends the turn when the agent does not have %s, which Seira's list has or may have, and reads that list again", async (model, unconfirmed) => {
    const { after, refresh } = wait(model, { unconfirmed });
    expect(await after(14)).toBe("waits");
    const error = await after(3);
    expect(error).toMatchObject({ message: expect.stringContaining(`Agent does not offer ${model} at the moment`), acpSessionFailure: true });
    expect(classifyError({ text: (error as Error).message }).transient).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, ""])("goes on with another model half a second after the agent has loaded when the turn names none (%j)", async (none) => {
    expect(await wait(none).after(0.6)).toBe("goes on");
  });

  it.each([["mine", true], ["retired", false]])("ends the turn after a minute of loading, and keeps the process (%s)", async (model, fresh) => {
    const { after, refresh } = wait(model, { looksMs: 5_000, fresh });
    expect(await after(59)).toBe("waits");
    const error = await after(7);
    expect(error).toMatchObject({ message: expect.stringContaining("Agent is still loading its models") });
    expect(error).not.toHaveProperty("acpSessionFailure");
    expect(classifyError({ text: (error as Error).message }).transient).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("passes on any other failure of the request", async () => {
    expect(await wait("mine", { code: -32603 }).after(0)).toMatchObject({ message: "model not found", code: -32603 });
  });
});
