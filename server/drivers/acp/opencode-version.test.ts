// OpenCode 1 and 2 through the real driver. The fake ends at start, as OpenCode 1.19.6 does, when a 1.x version gets OpenCode 2's rules.
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import type { TurnFolders } from "../../folder-access.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { runningProcess } from "../../testing/running-process.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const MODEL = "opencode/big-pickle";
const ONE = "1.19.6", TWO = "opencode v2.6.7";
const LIMITED: TurnFolders = { limited: true, grants: [] };
const OUTSIDE = { action: "external_directory", resource: "*", effect: "deny" };

const opened: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
afterEach(async () => {
  for (const { scratch, instance, recorder } of opened.splice(0)) {
    recorder.stop();
    await instance.dispose();
    await removeTempDir(scratch);
  }
});

/** An instance whose program is a file of its own: `install` replaces it, `select` changes what the same file starts, as
 * the shim of a version manager does, and `named` is what `--version` prints when that is another version. */
async function open(version: string, environment: Record<string, string> = {}) {
  const scratch = mkdtempSync(join(tmpdir(), "seira-opencode-version-"));
  const cli = join(scratch, "opencode.mjs"), selected = join(scratch, "version"), runs = join(scratch, "runs.log"), dump = join(scratch, "env.json");
  const work = join(scratch, "work");
  mkdirSync(work);
  writeFileSync(join(work, "AGENTS.md"), "project instructions");
  let installs = 0;
  const select = (next: string, named = next) => writeFileSync(selected, JSON.stringify({ next, named }));
  const install = (next: string) => {
    select(next);
    writeFileSync(cli, [
      "#!/usr/bin/env node", `// copy ${++installs}`,
      'import { appendFileSync, readFileSync } from "node:fs";',
      `const { next, named } = JSON.parse(readFileSync(${JSON.stringify(selected)}, "utf8"));`,
      'const version = process.argv[2] === "--version" ? named : next;',
      `appendFileSync(${JSON.stringify(runs)}, process.argv[2] + "\\n");`,
      'Object.assign(process.env, { FAKE_ACP_VERSION: version, FAKE_ACP_AGENT_NAME: "OpenCode", FAKE_ACP_AGENT_VERSION: version.replace("opencode v", "") });',
      // As on Windows, where a process that Seira ends gives an error code.
      'if (process.argv[2] === "acp") process.on("exit", () => { process.exitCode ||= 1; });',
      `await import(${JSON.stringify(pathToFileURL(FAKE_CLI).href)});`,
    ].join("\n"), { mode: 0o755 });
    // A file that was just written is never held to be unchanged.
    const before = Date.now() / 1000 - 60 + installs;
    utimesSync(cli, before, before);
  };
  install(version);
  const instance = await createOpenCodeDriver(async () => ({ default: MODEL, options: [{ id: MODEL, label: MODEL }] })).create({
    instanceId: "opencode-version", displayName: "OpenCode", enabled: true, config: { cli, fullAuto: false, workspace: scratch },
    environment: { HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: MODEL, FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_DUMP: join(scratch, "methods.json"), ...environment },
  });
  const recorder = recordEvents(instance.adapter);
  opened.push({ scratch, instance, recorder });
  const turn = (input: Partial<SendTurnInput> = {}): SendTurnInput => ({ threadId: "t-version", botId: "bot-7", text: "hi", model: MODEL, approvalMode: "ask", cwd: work, ...input });
  const run = async (input: Partial<SendTurnInput> = {}) => {
    const { turnId } = await instance.adapter.sendTurn(turn(input));
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const failure = recorder.events.find((event) => event.type === "runtime.error" && event.turnId === turnId);
    return { done, failure };
  };
  const launched = () => {
    const { env, pid } = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string>; pid: number };
    return { env, pid, config: env.OPENCODE_CONFIG_CONTENT === undefined ? undefined : JSON.parse(env.OPENCODE_CONFIG_CONTENT), policy: JSON.parse(env.OPENCODE_PERMISSION) };
  };
  return {
    instance, scratch, work, turn, run, launched, install, select,
    started: (what: "acp" | "--version") => readFileSync(runs, "utf8").split("\n").filter((line) => line === what).length,
    methods: () => JSON.parse(readFileSync(join(scratch, "methods.json"), "utf8")) as string[],
  };
}

describe("a turn on OpenCode 1", () => {
  const levels = ["ask", "auto", "full"] as const;
  it.each(levels)("starts at %s without a folder setting, with its rules in OPENCODE_PERMISSION alone", async (approvalMode) => {
    const f = await open(ONE);
    expect((await f.run({ approvalMode })).done).toMatchObject({ ok: true });
    const { env, config, policy } = f.launched();
    expect(config).toBeUndefined();
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
    if (approvalMode === "full") expect(policy).toMatchObject({ "*": "allow", external_directory: "allow" });
    else expect(Object.values(policy.external_directory)).toContain("allow");
  });

  it.each(levels)("starts at %s with limited and read-only folders, and gets the project's instruction files by name", async (approvalMode) => {
    const f = await open(ONE);
    const folder = join(f.scratch, "customer");
    const turns: Array<[string, TurnFolders]> = [["t-limited", LIMITED], ["t-read-only", { limited: false, grants: [{ path: folder, write: false }] }]];
    for (const [threadId, folders] of turns) {
      expect((await f.run({ threadId, approvalMode, folders })).done).toMatchObject({ ok: true });
      const { env, config, policy } = f.launched();
      expect(config).toEqual({ instructions: [join(f.work, "AGENTS.md")] });
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      if (folders.limited) expect(Object.entries(policy.external_directory)[0]).toEqual(["*", "deny"]);
      else expect(policy.edit).toMatchObject({ [folder]: "deny", [join(folder, "**")]: "deny" });
    }
  });

  it("answers a text call outside a conversation", async () => {
    const f = await open(ONE, { FAKE_ACP_TEXT_REPLY: "a summary" });
    expect(await f.instance.generateMemoryText!("Summarise.")).toBe("a summary");
  });
});

describe("which OpenCode a turn starts", () => {
  it.each([TWO, "opencode v2.2.5", "2.6.7", "11.19.6", "0.0.0-dev-202611170722", "opencode 1.19.6 or later", "local"])("gives OpenCode 2's rules to a program that prints %s", async (version) => {
    const f = await open(version);
    expect((await f.run({ folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.permissions[0]).toEqual(OUTSIDE);
  });

  it.each(["ask", "full"] as const)("gives OpenCode 2's rules when the version cannot be read, so that OpenCode 1 does not run at all (%s)", async (approvalMode) => {
    const f = await open(TWO, { FAKE_ACP_VERSION_REJECT: "1" });
    expect((await f.run({ approvalMode, folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.permissions[0]).toEqual(OUTSIDE);
    f.install(ONE);
    const ended = await f.run({ threadId: "t-one", approvalMode, folders: LIMITED });
    expect(ended.done).toMatchObject({ ok: false });
    expect(ended.failure).toMatchObject({ message: expect.stringContaining("V2 permissions are not supported") });
  });

  it.each([undefined, LIMITED])("ends the kept process when the program changes from 1 to 2, and reads each copy's version once", async (folders) => {
    const f = await open(ONE);
    for (let turns = 0; turns < 2; turns += 1) expect((await f.run({ approvalMode: "full", folders })).done).toMatchObject({ ok: true });
    const kept = f.launched().pid;
    expect([f.started("acp"), f.started("--version")]).toEqual([1, 1]);
    f.install(TWO);
    for (let turns = 0; turns < 2; turns += 1) expect((await f.run({ approvalMode: "full", folders })).done).toMatchObject({ ok: true });
    expect([f.started("acp"), f.started("--version")]).toEqual([2, 2]);
    expect(f.launched().pid).not.toBe(kept);
    if (folders) expect(f.launched().config.permissions[0]).toEqual(OUTSIDE);
  });

  it.each([TWO, ONE])("opens no session in a process of another version than its environment is for, and then takes its word (--version prints %s)", async (named) => {
    const f = await open(ONE);
    expect((await f.run({ threadId: "t-first", folders: LIMITED })).done).toMatchObject({ ok: true });
    f.select(TWO, named);
    const refused = await f.run({ folders: LIMITED });
    expect(refused.done).toMatchObject({ ok: false });
    expect(refused.failure).toMatchObject({ message: "OpenCode changed to another version while it started. Send your message again." });
    expect(f.methods()).toEqual(["initialize"]);
    const { pid } = f.launched();
    await expect.poll(() => runningProcess(pid), { timeout: 10_000 }).toBe(false);
    expect((await f.run({ folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.permissions[0]).toEqual(OUTSIDE);
  });

  it("reads the version again after a process that ended with an error", async () => {
    const f = await open(TWO);
    expect((await f.run({ threadId: "t-first", folders: LIMITED })).done).toMatchObject({ ok: true });
    f.select(ONE);
    const ended = await f.run({ folders: LIMITED });
    expect(ended.done).toMatchObject({ ok: false });
    expect(ended.failure).toMatchObject({ message: expect.stringContaining("V2 permissions are not supported") });
    expect((await f.run({ folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config).toEqual({ instructions: [join(f.work, "AGENTS.md")] });
  });

  it("still runs one turn at a time on a thread", async () => {
    const f = await open(TWO);
    expect((await f.run()).done).toMatchObject({ ok: true });
    const both = await Promise.allSettled([f.instance.adapter.sendTurn(f.turn()), f.instance.adapter.sendTurn(f.turn())]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((result) => result.status === "rejected")).toMatchObject({ reason: new Error("a turn is already running on this thread") });
  });
});
