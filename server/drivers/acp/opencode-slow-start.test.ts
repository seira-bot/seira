// OpenCode 2 opens a session after five seconds, also when it still loads its settings then (2.5.1, 2.6.7). The list of models
// is not whole until it has loaded them.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { createOpenCodeDriver, discoverOpenCodeModels, resetOpenCodeModelCache, type OpenCodeCatalogLoader } from "./opencode-go.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const EARLY = "opencode/big-pickle,opencode/deepseek-free", MINE = "chutes/mine", OTHER = "venice/other", WHOLE = `${EARLY},${MINE},${OTHER}`;

const open: Array<{ scratch: string; instance?: ProviderInstance; recorder?: EventRecorder }> = [];
afterEach(async () => {
  for (const { scratch, instance, recorder } of open.splice(0)) {
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  }
  resetOpenCodeModelCache();
});

function slow(loadingMs: number, more: Record<string, string> = {}): Record<string, string> {
  const scratch = mkdtempSync(join(tmpdir(), "seira-opencode-slow-"));
  open.push({ scratch });
  return {
    HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "fixture-key", FAKE_ACP_MODELS_LIST: "v2",
    FAKE_ACP_MODELS: WHOLE, FAKE_ACP_LOADING_MODELS: EARLY, FAKE_ACP_LOADING_MS: String(loadingMs), FAKE_ACP_DUMP: join(scratch, "dump.json"), ...more,
  };
}

const catalog = (ids: string, first = ids.split(",")[0]!) => ({ default: first, options: ids.split(",").map((id) => ({ id, label: id })) });

async function start(environment: Record<string, string>, load: OpenCodeCatalogLoader) {
  const instance = await createOpenCodeDriver(load).create({
    instanceId: "opencode-slow", displayName: "OpenCode", enabled: true, config: { cli: FAKE_CLI, fullAuto: false, workspace: environment.HOME }, environment,
  });
  const recorder = recordEvents(instance.adapter);
  Object.assign(open.at(-1)!, { instance, recorder });
  await instance.startupModelRefresh;
  return async (model?: string, exactModel?: boolean) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-slow", text: "hello", ...(model === undefined ? {} : { model }), exactModel });
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId, 20_000);
    const events = recorder.events.filter((event) => event.turnId === turnId);
    return { done, events, notices: events.filter((event) => event.type === "runtime.notice") };
  };
}
/** The model of each prompt that OpenCode got. */
const prompted = (environment: Record<string, string>) => {
  try { return readFileSync(`${environment.FAKE_ACP_DUMP}.prompts.jsonl`, "utf8").trim().split("\n").map((line) => JSON.parse(line).model); } catch { return []; }
};

describe("a turn on an OpenCode that starts slowly", () => {
  it.each([["the chosen model", MINE], ["a model that the person typed", `typed::${MINE}`], ["the first choice of Seira's list", undefined], ["that one for a model without a name", ""]])("runs on %s once OpenCode lists it", async (_what, model) => {
    const environment = slow(1_500), run = await start(environment, async () => catalog(WHOLE, MINE));
    const { done, events, notices } = await run(model);
    expect(done).toMatchObject({ ok: true });
    expect(events.find((event) => event.type === "session.started")).toMatchObject({ model: MINE });
    expect(notices).toEqual([]);
    expect(prompted(environment)).toEqual([MINE]);
  });

  it("goes on looking when OpenCode refuses the model while it loads", async () => {
    const environment = slow(4_600, { FAKE_ACP_LOOKS_MS: "4200" }), run = await start(environment, async () => catalog(EARLY));
    expect((await run(MINE)).done).toMatchObject({ ok: true });
    expect(prompted(environment)).toEqual([MINE]);
  }, 20_000);

  it("runs on another model, with a notice, once OpenCode has loaded and nobody lists the chosen one", async () => {
    const environment = slow(1_000), run = await start(environment, async () => catalog(WHOLE, MINE));
    const { done, notices } = await run("chutes/retired");
    expect(done).toMatchObject({ ok: true });
    expect(notices).toMatchObject([{ message: expect.stringContaining(`no longer offers chutes/retired, so this conversation uses ${MINE}`) }]);
    expect(prompted(environment)).toEqual([MINE]);
  });
});

it("ends a routine's run instead of moving it to another model once nobody lists its model", async () => {
  const environment = slow(1_000), run = await start(environment, async () => catalog(WHOLE, MINE));
  const { done, events, notices } = await run("chutes/retired", true);
  expect(done).toMatchObject({ ok: false });
  expect(events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining("does not offer chutes/retired, so this run did not start") });
  expect([notices, prompted(environment)]).toEqual([[], []]);
  expect((await run(MINE, true)).done).toMatchObject({ ok: true });
});

describe("the list of an OpenCode that starts slowly", () => {
  const ids = async (environment: Record<string, string>) => (await discoverOpenCodeModels({ ...process.env, ...environment }, FAKE_CLI)).options.map(({ id }) => id);

  it.each([[1_000, "5000"], [4_600, "4200"]])("waits %i ms for all models", async (loadingMs, looksMs) => {
    expect(await ids(slow(loadingMs, { FAKE_ACP_LOOKS_MS: looksMs }))).toEqual(WHOLE.split(","));
  }, 30_000);

  it("leaves the last list in place when OpenCode ends before it has loaded", async () => {
    const environment = slow(1);
    expect(await ids(environment)).toEqual(WHOLE.split(","));
    expect(await ids({ ...environment, FAKE_ACP_LOADING_MS: "60000", FAKE_ACP_EXIT_ON_MODEL: "seira/none" })).toEqual(WHOLE.split(","));
  }, 30_000);
});
