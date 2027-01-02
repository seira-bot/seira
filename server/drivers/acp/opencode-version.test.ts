// OpenCode 1 and 2 through the real driver. The fake ends at start, as OpenCode 1.19.6 does, when a 1.x version gets OpenCode 2's rules.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import type { TurnFolders } from "../../folder-access.ts";
import { leftSessionNotice, rebuiltSessionNotice } from "../../resume-recovery.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { openCode1Answer } from "../../testing/opencode-answers.ts";
import { runningProcess } from "../../testing/running-process.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";
import * as quietStatus from "./quiet-status.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const MODEL = "opencode/big-pickle";
const ONE = "1.19.6", TWO = "opencode v2.6.7";
const LIMITED: TurnFolders = { limited: true, grants: [] };
const OUTSIDE = { action: "external_directory", resource: "*", effect: "deny" };
const SCRIPT = `const list = ["a", "b"];\nfor (const name of list) await tools.shell({ command: "touch " + name });\n${"// more ".repeat(60)}\nreturn "ok"`;

const opened: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
    environment: { HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: MODEL, FAKE_ACP_DUMP: dump, FAKE_ACP_RPC_DUMP: join(scratch, "methods.json"), FAKE_ACP_SESSIONS_FILE: join(scratch, "sessions.json"), ...environment },
  });
  const recorder = recordEvents(instance.adapter);
  opened.push({ scratch, instance, recorder });
  const turn = (input: Partial<SendTurnInput> = {}): SendTurnInput => ({ threadId: "t-version", botId: "bot-7", text: "hi", model: MODEL, approvalMode: "ask", cwd: work, ...input });
  const run = async (input: Partial<SendTurnInput> = {}) => {
    const { turnId } = await instance.adapter.sendTurn(turn(input));
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const failure = recorder.events.find((event) => event.type === "runtime.error" && event.turnId === turnId);
    const session = recorder.events.find((event) => event.type === "session.started" && event.turnId === turnId);
    return { done, failure, session };
  };
  const launched = () => {
    const { env, pid } = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string>; pid: number };
    return { env, pid, config: env.OPENCODE_CONFIG_CONTENT === undefined ? undefined : JSON.parse(env.OPENCODE_CONFIG_CONTENT), policy: env.OPENCODE_PERMISSION === undefined ? undefined : JSON.parse(env.OPENCODE_PERMISSION) };
  };
  return {
    instance, recorder, scratch, work, turn, run, launched, install, select,
    started: (what: "acp" | "--version") => readFileSync(runs, "utf8").split("\n").filter((line) => line === what).length,
    methods: () => JSON.parse(readFileSync(join(scratch, "methods.json"), "utf8")) as string[],
  };
}

describe("a turn on OpenCode 1", () => {
  const levels = ["ask", "auto", "full"] as const;
  it.each(levels)("starts at %s without a folder setting, with its rules in the form that it takes", async (approvalMode) => {
    const f = await open(ONE);
    expect((await f.run({ approvalMode })).done).toMatchObject({ ok: true });
    const { env, config, policy } = f.launched();
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
    if (approvalMode === "full") {
      expect(config).toEqual({ experimental: { mcp_timeout: 960_000 } });
      expect(policy).toMatchObject({ "*": "allow", external_directory: "allow" });
    } else {
      expect(Object.keys(config.agent)).toEqual(["plan", "explore"]);
      expect(Object.values(policy["external_director?"])).toContain("allow");
      expect(policy).toMatchObject({ "bas?": { "*": "ask" }, "edi?": { "*": "ask" }, "tas?": { "*": "deny" } });
    }
  });

  it.each(levels)("waits at %s as long as Seira's longest tool call for an MCP server, and keeps the person's settings", async (approvalMode) => {
    const mine = { theme: "dark", experimental: { batch_tool: true }, mcp: { slow: { type: "local", command: ["slow"], timeout: 5_000 } } };
    const f = await open(ONE, { OPENCODE_CONFIG_CONTENT: JSON.stringify(mine) });
    expect((await f.run({ approvalMode })).done).toMatchObject({ ok: true });
    expect(f.launched().config).toMatchObject({ ...mine, experimental: { batch_tool: true, mcp_timeout: 960_000 } });
  });

  it.each(levels)("starts at %s with limited and read-only folders, and gets the project's instruction files by name", async (approvalMode) => {
    const f = await open(ONE);
    const folder = join(f.scratch, "customer");
    const turns: Array<[string, TurnFolders]> = [["t-limited", LIMITED], ["t-read-only", { limited: false, grants: [{ path: folder, write: false }] }]];
    for (const [threadId, folders] of turns) {
      expect((await f.run({ threadId, approvalMode, folders })).done).toMatchObject({ ok: true });
      const { env, config, policy } = f.launched();
      expect(config.instructions).toEqual([join(f.work, "AGENTS.md")]);
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      if (folders.limited) expect(Object.entries(policy["external_director?"])[0]).toEqual(["*", "deny"]);
      else expect(policy["edi?"]).toMatchObject({ [folder]: "deny", [join(folder, "**")]: "deny" });
    }
  });

  /** A rule of the person's for other folders or for changes, alone, and before or after one that allows everything. */
  const around = (rules: object[]) => rules.flatMap((permission) => [permission, { ...permission, "*": "allow" }, { "*": "allow", ...permission }]).map((permission) => ({ permission }));

  it.each(levels)("keeps a limited turn to its folders whatever the person's settings say (%s)", async (approvalMode) => {
    const f = await open(ONE);
    const chosen = join(f.scratch, "chosen"), other = join(f.scratch, "other");
    await f.run({ approvalMode, folders: { limited: true, grants: [{ path: chosen, write: true }] } });
    const { env } = f.launched();
    const words = ["deny", "ask", "allow", { "*": "deny", "/srv/x/*": "allow" }, { "/srv/x/*": "deny" }, { [join(chosen, "*")]: "deny" }];
    for (const settings of [{}, { permission: "allow" }, { permission: "deny" }, ...around(words.map((external_directory) => ({ external_directory })))]) {
      const says = [other, "/srv/x", chosen].map((folder) => openCode1Answer({ settings: [settings], variable: env.OPENCODE_PERMISSION }, "external_directory", join(folder, "*")));
      expect([settings, says]).toEqual([settings, ["deny", "deny", "allow"]]);
    }
  });

  it.each(levels)("keeps a read-only folder closed to changes whatever the person's settings say (%s)", async (approvalMode) => {
    const f = await open(ONE);
    for (const name of ["objects", "refs"]) mkdirSync(join(f.scratch, ".git", name), { recursive: true });
    writeFileSync(join(f.scratch, ".git", "HEAD"), "ref: refs/heads/main\n");
    await f.run({ approvalMode, folders: { limited: false, grants: [{ path: join(f.scratch, "docs"), write: false }] } });
    const { env } = f.launched();
    const answer = (settings: object, path: string) => openCode1Answer({ settings: [settings], variable: env.OPENCODE_PERMISSION }, "edit", path);
    // OpenCode 1 names a file by its path from the root of the repository.
    for (const settings of [{}, { permission: "allow" }, ...around(["deny", "ask", "allow", { "src/*": "deny" }, { "*.md": "allow" }].map((edit) => ({ edit })))])
      expect([settings, answer(settings, "docs/a.md"), answer(settings, "docs")]).toEqual([settings, "deny", "deny"]);
    expect(answer({}, "docs-too/a.md")).toBe(approvalMode === "full" ? "allow" : "ask");
  });

  describe("a helper agent that stands still", () => {
    const helper = JSON.stringify({ title: "work", kind: "think", rawInput: { description: "work", prompt: "x", subagent_type: "general" } });
    const start = async (version: string, approvalMode: SendTurnInput["approvalMode"], silence = "300") => {
      vi.stubEnv("SEIRA_ACP_PROMPT_IDLE_TIMEOUT_MS", silence);
      const gate = join(tmpdir(), `seira-opencode-gate-${randomUUID()}`);
      const f = await open(version, { FAKE_ACP_MODE: "slow-tool", FAKE_ACP_TOOL_CALL: helper, FAKE_ACP_TOOL_GATE: gate });
      return { ...f, gate, ended: f.run({ approvalMode }) };
    };

    it.each(["silence", "no sign of life"])("ends the turn in words that name the question nobody saw, after %s", async (sign) => {
      if (sign === "no sign of life") {
        vi.spyOn(quietStatus, "sampleProcessTree").mockResolvedValue({ cpuMs: 0, connections: 0 });
        for (const [name, ms] of [["QUIET_NOTICE", "40"], ["QUIET_TICK", "20"], ["NO_SIGNS_STOP", "60"]]) vi.stubEnv(`SEIRA_ACP_${name}_MS`, ms);
      }
      const { ended, recorder } = await start(ONE, "ask", sign === "silence" ? "300" : "60000");
      const { done, failure } = await ended;
      expect(done).toMatchObject({ ok: false });
      expect(failure).toMatchObject({ stalled: true, message: expect.stringMatching(/^The turn stood still.* helper agent .*Full access.*OpenCode 2\.$/u) });
      const notices = recorder.events.flatMap((event) => event.type === "runtime.notice" ? [event.message] : []);
      expect(notices).toEqual(sign === "silence" ? [] : [expect.stringMatching(/^OpenCode 1 cannot show what a helper agent asks.*Press Stop to end the turn\.$/u)]);
    });

    it.each([[ONE, "full"], [TWO, "ask"]] as const)("runs as long as it needs where it can ask or need not (%s, %s)", async (version, approvalMode) => {
      const { ended, gate } = await start(version, approvalMode);
      await new Promise((done) => setTimeout(done, 1_200));
      writeFileSync(gate, "");
      expect((await ended).done).toMatchObject({ ok: true });
      rmSync(gate);
    });
  });

  it("answers a text call outside a conversation", async () => {
    const f = await open(ONE, { FAKE_ACP_TEXT_REPLY: "a summary" });
    expect(await f.instance.generateMemoryText!("Summarise.")).toBe("a summary");
  });
});

it.each<[string, object, object]>([
  ["the whole script that asks", { name: "execute", kind: "other", title: "execute", rawInput: { code: SCRIPT, timeout: 5 } }, { tool: "shell", command: { command: SCRIPT } }],
  ["a tool of another kind as it is", { name: "edit", kind: "edit", title: "a.ts", rawInput: { path: "a.ts", code: "x" } }, { tool: "edit", summary: "a.ts", command: undefined }],
  ["a script without text as it is", { name: "execute", kind: "other", title: "execute", rawInput: { code: " " } }, { tool: "other", summary: "execute", command: undefined }],
])("shows on the card %s", async (_what, toolCall, card) => {
  const f = await open(TWO, { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ toolCallId: "c", ...toolCall }) });
  const ended = f.run();
  const asked = await f.recorder.until((event) => event.type === "request.opened");
  expect(asked).toMatchObject(card);
  await f.instance.adapter.respondToRequest("t-version", (asked as { requestId: string }).requestId, { behavior: "allow" });
  expect((await ended).done).toMatchObject({ ok: true });
});

describe("an earlier session of OpenCode 2", () => {
  const READ_ONLY: TurnFolders = { limited: false, grants: [{ path: "/srv/docs", write: false }] };
  /** One turn after another, each with other folders or another level than the last and so in a process of its own. */
  async function conversation(...turns: Array<{ folders?: TurnFolders; approvalMode?: "ask" | "full"; before?: (stored: string) => void; stop?: true; notice?: (engine: string) => string }>) {
    const f = await open(TWO, { FAKE_ACP_HANG_ON: "wait", FAKE_ACP_CANCEL_STOP_REASON: "end_turn" }), stored = join(f.scratch, "sessions.json"), seen = [];
    let resumeCursor: string | undefined;
    for (const { folders, approvalMode = "ask", before, stop, notice = leftSessionNotice } of turns) {
      before?.(stored);
      const ended = f.run({ folders, approvalMode, ...(stop ? { text: "wait" } : {}), ...(resumeCursor ? { resumeCursor, recoveryText: "Earlier messages\nhi" } : {}) });
      if (stop) { await vi.waitFor(() => expect(f.methods()).toContain("session/prompt"), { timeout: 10_000 }); await f.instance.adapter.interruptTurn("t-version"); }
      const { done, session } = await ended;
      expect(done).toMatchObject({ ok: true, stopReason: stop ? "cancelled" : null });
      if (session?.type !== "session.started") throw new Error("no session");
      seen.push([session.rebuilt === true ? "rebuilt" : session.sessionId === resumeCursor ? "same" : "new", ...f.methods().filter((method) => /^session\/(?:list|load|new)$/u.test(method))]);
      expect(f.recorder.events.flatMap((event) => event.type === "runtime.notice" && event.turnId === session.turnId ? [event.message] : [])).toEqual(session.rebuilt === true ? [notice("OpenCode")] : []);
      resumeCursor = session.sessionId ?? undefined;
    }
    return seen;
  }
  const change = (edit: (sessions: Record<string, { cwd: string }>) => object) => (stored: string) => writeFileSync(stored, JSON.stringify(edit(JSON.parse(readFileSync(stored, "utf8")))));

  const NEW = ["new", "session/new"], SAME = ["same", "session/list", "session/load"], REBUILT = ["rebuilt", "session/list", "session/new"];
  const FULL = { approvalMode: "full" } as const, ASK = { approvalMode: "ask" } as const;

  it("goes on from one turn that asks or limits its folders to the next", async () => {
    expect(await conversation({ folders: LIMITED }, { folders: READ_ONLY }, ASK, { ...FULL, folders: LIMITED })).toEqual([NEW, SAME, SAME, SAME]);
  });

  it("is found on a later page of the sessions", async () => {
    const before = change((sessions) => ({ ...Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, { cwd: "/srv/other" }])), ...sessions }));
    expect((await conversation(ASK, { folders: LIMITED, before }))[1]).toEqual(["same", "session/list", "session/list", "session/list", "session/load"]);
  });

  it.each([LIMITED, READ_ONLY])("makes way for a new one, with the earlier messages, when a turn with neither has used it (%j)", async (folders) => {
    expect(await conversation(FULL, { folders })).toEqual([NEW, REBUILT]);
    expect(await conversation({ folders }, FULL, ASK, { folders }, { ...FULL, folders })).toEqual([NEW, ["same", "session/load"], SAME, REBUILT, SAME]);
  });

  it.each([ASK, { folders: LIMITED }])("makes way for a new one when it works in another folder (%j)", async (turn) => {
    const before = change((sessions) => Object.fromEntries(Object.entries(sessions).map(([id, session]) => [id, { ...session, cwd: "/srv/other" }])));
    expect((await conversation({ folders: READ_ONLY }, { ...turn, before }))[1]).toEqual(REBUILT);
  });

  it("makes way for a new one, with the earlier messages, at Full access when OpenCode has it in another folder", async () => {
    const before = change((sessions) => Object.fromEntries(Object.entries(sessions).map(([id, session]) => [id, { ...session, cwd: "/srv/other" }])));
    expect((await conversation(ASK, { ...FULL, before, notice: rebuiltSessionNotice }))[1]).toEqual(["rebuilt", "session/load", "session/new"]);
  });

  it("makes way for a new one, with the earlier messages, when OpenCode no longer has it", async () => {
    const before = change((sessions) => ({ other: Object.values(sessions)[0] }));
    expect((await conversation(ASK, { folders: LIMITED, before, notice: rebuiltSessionNotice }))[1]).toEqual(REBUILT);
  });

  it("makes way for a new one at Ask after a turn with Full access that was stopped, and no other", async () => {
    const STOPPED = { ...FULL, stop: true } as const;
    expect(await conversation(STOPPED, ASK)).toEqual([NEW, REBUILT]);
    expect((await conversation(STOPPED, FULL, ASK))[2]).toEqual(SAME);
    expect(await conversation({ ...ASK, stop: true }, { folders: LIMITED })).toEqual([NEW, SAME]);
  });

  it("goes on in a turn with Full access and no limits, whichever turn used it last", async () => {
    expect(await conversation(ASK, FULL, { ...FULL, folders: { limited: false, grants: [{ path: "/srv/rw", write: true }] } })).toEqual([NEW, ["same", "session/load"], ["same", "session/load"]]);
  });
});

describe("which OpenCode a turn starts", () => {
  it.each([TWO, "opencode v2.2.5", "2.6.7", "11.19.6", "0.0.0-dev-202611170722", "opencode 1.19.6 or later", "local"])("gives OpenCode 2's rules to a program that prints %s", async (version) => {
    const f = await open(version);
    expect((await f.run({ folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.permissions).toContainEqual(OUTSIDE);
  });

  it.each(["ask", "full"] as const)("gives OpenCode 2's rules when the version cannot be read, so that OpenCode 1 does not run at all (%s)", async (approvalMode) => {
    const f = await open(TWO, { FAKE_ACP_VERSION_REJECT: "1" });
    expect((await f.run({ approvalMode, folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.permissions).toContainEqual(OUTSIDE);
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
    if (folders) expect(f.launched().config.permissions).toContainEqual(OUTSIDE);
  });

  it("starts OpenCode 2 again at an Ask level when the project's settings have changed, and else keeps it", async () => {
    const f = await open(TWO), starts = async () => { await f.run(); return f.started("acp"); };
    expect([await starts(), await starts()]).toEqual([1, 1]);
    writeFileSync(join(f.work, "opencode.json"), '{"agent":{"build":{"permission":"allow"}}}');
    expect([await starts(), await starts()]).toEqual([2, 2]);
    expect(f.launched().config.agents.build.permissions).toContainEqual({ action: "shell", resource: "*", effect: "ask" });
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
    expect(f.launched().config.permissions).toContainEqual(OUTSIDE);
  });

  it("reads the version again after a process that ended with an error", async () => {
    const f = await open(TWO);
    expect((await f.run({ threadId: "t-first", folders: LIMITED })).done).toMatchObject({ ok: true });
    f.select(ONE);
    const ended = await f.run({ folders: LIMITED });
    expect(ended.done).toMatchObject({ ok: false });
    expect(ended.failure).toMatchObject({ message: expect.stringContaining("V2 permissions are not supported") });
    expect((await f.run({ folders: LIMITED })).done).toMatchObject({ ok: true });
    expect(f.launched().config.instructions).toEqual([join(f.work, "AGENTS.md")]);
  });

  it("still runs one turn at a time on a thread", async () => {
    const f = await open(TWO);
    expect((await f.run()).done).toMatchObject({ ok: true });
    const both = await Promise.allSettled([f.instance.adapter.sendTurn(f.turn()), f.instance.adapter.sendTurn(f.turn())]);
    expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(both.find((result) => result.status === "rejected")).toMatchObject({ reason: new Error("a turn is already running on this thread") });
  });
});
