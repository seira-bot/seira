// Command Code's accounts with synthetic keys only: which key a process gets, and that no conversation changes accounts.
import { scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeFileDurably } from "../../atomic.ts";
import { botBox } from "../../bot-box/box.ts";
import type { BoxRequest } from "../../bot-box/plan.ts";
import { DATA_DIR, ensureDirs } from "../../config.ts";
import type { ProviderInstance, SendTurnInput } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { bindCommandCodeAccount, carryCommandCodeAccounts, commandCodeAccountsOf, commandCodeCredential, commandCodeHome, mixCommandCodeAccounts, newCommandCodeAccountId, outsideLoginPaths, removeCommandCodeAccount, signOutCommandCodeAccount } from "./command-code-accounts.ts";
import { CommandCodeAgentDriver } from "./command-code.ts";

vi.mock("../../atomic.ts", async (original) => {
  const real = await original<typeof import("../../atomic.ts")>();
  return { ...real, writeFileDurably: vi.fn(real.writeFileDurably) };
});

vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, scryptSync: vi.fn(real.scryptSync) };
});

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "../../testing/fake-acp-cli.ts");
const A = "synthetic-key-aaaa", B = "synthetic-key-bbbb", INHERITED = "synthetic-key-inherited";
const homeVar = process.platform === "win32" ? "USERPROFILE" : "HOME";

let scratch: string, home: string, cli: string, record: string, turns = 0;
let live: ProviderInstance[] = [];

beforeEach(() => {
  ensureDirs();
  scratch = mkdtempSync(join(tmpdir(), "seira-command-code-accounts-"));
  home = join(scratch, "home");
  record = join(scratch, "launches.jsonl");
  cli = join(scratch, "command-code.mjs");
  writeFileSync(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(command|cmd_|home$|userprofile$|xdg_[a-z]+_home)/i.test(name)));
appendFileSync(${JSON.stringify(record)}, JSON.stringify(env) + "\\n");
await import(${JSON.stringify(pathToFileURL(FAKE_CLI).href)});
`, { mode: 0o755 });
});
afterEach(async () => {
  for (const instance of live) await instance.dispose();
  live = [];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeTempDir(scratch);
});

async function open(instanceId: string, environment: Record<string, string> = {}) {
  const instance = await CommandCodeAgentDriver.create({ instanceId, displayName: "Command Code", enabled: true, environment, config: { cli, fullAuto: false } });
  live.push(instance);
  const recorder = recordEvents(instance.adapter);
  const send = async (threadId: string, more: Partial<SendTurnInput> = {}) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId, text: `private question ${turns += 1}`, cwd: scratch, ...more } as SendTurnInput);
    const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
    const failure = recorder.events.find((event) => event.type === "runtime.error" && event.turnId === turnId);
    const session = recorder.events.findLast((event) => event.type === "session.started" && event.threadId === threadId);
    return { ok: done.type === "turn.completed" && done.ok, stopReason: done.type === "turn.completed" ? done.stopReason : undefined,
      failure: failure?.type === "runtime.error" ? failure : undefined, cursor: session?.type === "session.started" ? session.sessionId : undefined };
  };
  return { instance, send };
}
const launches = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, string>) : [];
const keys = () => launches().map((env) => env.COMMAND_CODE_API_KEY);
const login = (key: string) => {
  mkdirSync(join(home, ".commandcode"), { recursive: true });
  writeFileSync(join(home, ".commandcode", "auth.json"), JSON.stringify({ apiKey: key, userName: "someone" }));
};
const CHANGED = { ok: false, stopReason: "setup_required", failure: expect.objectContaining({ text: { key: "chat.notice.commandCodeAccountChanged" } }) };

describe("the login outside Seira", () => {
  let id: string;
  const outside = (environment: Record<string, string> = {}) => open(id, { [homeVar]: home, ...environment });
  beforeEach(() => { id = `outside-${Math.random().toString(36).slice(2)}`; });

  it("keeps a conversation on the account it began with, also after a restart, and never writes the login", async () => {
    login(A);
    const { instance, send } = await outside();
    const first = await send("thread");
    expect(first.ok).toBe(true);
    login(B);
    const swapped = readFileSync(join(home, ".commandcode", "auth.json"), "utf8");
    expect(await send("thread")).toMatchObject(CHANGED);
    expect(await send("thread", { resumeCursor: first.cursor, recoveryText: "everything said so far" })).toMatchObject(CHANGED);
    await instance.dispose();
    const again = await outside();
    expect(await again.send("thread", { resumeCursor: first.cursor })).toMatchObject(CHANGED);
    expect(await again.send("thread", { sessionReset: true, transcript: [{ role: "user", text: "earlier" }] })).toMatchObject(CHANGED);
    expect(await again.send("thread", { sessionReset: true, transcript: [] }), "a retry of the first message is not a fresh start").toMatchObject(CHANGED);
    expect(keys(), "the second account gets no process, so no turn").toEqual([A]);
    expect(readFileSync(join(home, ".commandcode", "auth.json"), "utf8")).toBe(swapped);
    login(A);
    expect((await again.send("thread", { resumeCursor: first.cursor })).ok).toBe(true);
  });

  it("lets the person start the conversation again with nothing of the earlier one", async () => {
    login(A);
    const { send } = await outside();
    await send("thread");
    login(B);
    expect(await send("thread", { sessionReset: true, freshStart: "divider", carriesEarlier: true }), "a teammate's result can be from before").toMatchObject(CHANGED);
    expect((await send("thread", { sessionReset: true, freshStart: "divider" })).ok).toBe(true);
    expect((await send("new-thread")).ok).toBe(true);
    expect(keys()).toEqual([A, B, B]);
    expect(await send("thread"), "back on the messages before the divider").toMatchObject(CHANGED);
    login(A);
    expect(await send("thread", { freshStart: "divider" }), "what follows it belongs to the second account").toMatchObject(CHANGED);
    expect((await send("thread")).ok).toBe(true);
  });

  it("tells which conversations its account may read", async () => {
    login(A);
    const { instance, send } = await outside();
    await send("thread");
    expect(instance.mayRead!("thread")).toBe(true);
    login(B);
    expect(instance.mayRead!("thread")).toBe(false);
    expect(instance.mayRead!("never-here")).toBe(true);
    await send("thread", { sessionReset: true, freshStart: "divider" });
    expect(instance.mayRead!("thread"), "half of it is the first account's").toBe(false);
  });

  it("puts a conversation that takes in another one's text on the same account, or on none", () => {
    bindCommandCodeAccount(id, "run-a", "", "account-a");
    bindCommandCodeAccount(id, "run-b", "", "account-b");
    mixCommandCodeAccounts("run-a", "chat", "divider");
    expect(commandCodeAccountsOf(id, "chat")).toEqual({ divider: "account-a" });
    mixCommandCodeAccounts("run-a", "chat", "divider");
    mixCommandCodeAccounts("other", "chat", "divider");
    expect(commandCodeAccountsOf(id, "chat")).toEqual({ divider: "account-a" });
    mixCommandCodeAccounts("run-b", "chat", "divider");
    expect(commandCodeAccountsOf(id, "chat")).toEqual({ divider: "untracked" });
  });

  it("keeps a copy of a conversation, and a chat that continues it, on the same accounts", async () => {
    login(A);
    const { send } = await outside();
    await send("thread");
    login(B);
    await send("thread", { sessionReset: true, freshStart: "divider" });
    carryCommandCodeAccounts("thread", "fork");
    carryCommandCodeAccounts("thread", "continued", "divider");
    expect(await send("fork")).toMatchObject(CHANGED);
    expect((await send("fork", { freshStart: "divider" })).ok).toBe(true);
    expect((await send("continued")).ok).toBe(true);
    login(A);
    expect(await send("continued")).toMatchObject(CHANGED);
  });

  it("does not fall through to the saved login when the key that overrode it goes away", async () => {
    login(B);
    const first = await outside({ COMMAND_CODE_API_KEY: A });
    const { cursor } = await first.send("thread");
    await first.instance.dispose();
    const { send } = await outside();
    expect(await send("thread", { resumeCursor: cursor })).toMatchObject(CHANGED);
    expect(keys()).toEqual([A]);
  });

  it("keeps a session from before accounts were tracked as history", async () => {
    login(A);
    const { send } = await outside();
    expect(await send("legacy", { resumeCursor: "session-of-unknown-account" })).toMatchObject(CHANGED);
    expect(launches()).toEqual([]);
  });

  it("starts nothing when the login changes between the check and the launch", async () => {
    login(A);
    const { send } = await outside();
    await expect(send("thread", { engineAdmission: async () => { login(B); } })).rejects.toThrow("another Command Code account");
    expect(launches()).toEqual([]);
    expect((await send("thread")).ok, "the refused start bound nothing").toBe(true);
    expect(keys()).toEqual([B]);
  });

  it.each([["empty", () => login("")], ["deleted", () => rmSync(join(home, ".commandcode", "auth.json"))]])("keeps nothing of a login in memory once its file is %s", (_how, logout) => {
    const look = () => commandCodeCredential({ [homeVar]: home }, id);
    login(A);
    look();
    const hashed = vi.mocked(scryptSync).mock.calls.length;
    logout();
    expect(look()).toBeNull();
    login(A);
    expect(look()).not.toBeNull();
    expect(vi.mocked(scryptSync).mock.calls.length).toBe(hashed + 1);
  });

  it("starts nothing when signed out, though a login may appear later", async () => {
    const { send } = await outside();
    expect(await send("thread")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(launches()).toEqual([]);
  });

  it("writes background text about a conversation only with that conversation's account", async () => {
    login(A);
    const { instance, send } = await outside({ FAKE_ACP_MODE: "text" });
    await send("thread");
    login(B);
    await expect(instance.generateMemoryText!("notes", { conversations: ["other-engine", "thread"] })).rejects.toThrow("another Command Code account");
    expect(keys()).toEqual([A]);
  });
});

describe("added accounts", () => {
  let boxes: BoxRequest[];
  const ids: string[] = [];
  const added = async (key?: string) => {
    const id = newCommandCodeAccountId();
    ids.push(id);
    const account = { id, ...await open(id) };
    if (key) await signIn(account.instance, key);
    return account;
  };
  const signIn = async (instance: ProviderInstance, key: string) => {
    const { flowId } = await instance.startAuthentication!();
    await instance.completeAuthentication!(flowId!, key);
    expect(await instance.getAuthentication!(flowId!)).toMatchObject({ phase: "succeeded" });
  };
  /** Turn launches only: a sign-in also reads the account's models. */
  const forget = async (instance: ProviderInstance) => { await instance.refreshModels?.().catch(() => {}); rmSync(record, { force: true }); };

  beforeEach(() => {
    boxes = [];
    vi.stubEnv("COMMAND_CODE_API_KEY", INHERITED);
    vi.stubEnv("command_code_api_key", INHERITED);
    vi.stubEnv("COMMANDCODE_API_ENV", "staging");
    vi.stubEnv("XDG_CONFIG_HOME", join(scratch, "xdg"));
    vi.stubEnv(homeVar, home);
    mkdirSync(home, { recursive: true });
    login(INHERITED);
    vi.spyOn(botBox, "enabled").mockReturnValue(true);
    vi.spyOn(botBox, "wrap").mockImplementation((request) => {
      boxes.push(request);
      return { command: request.command, args: [...request.args], env: request.env as Record<string, string>, plan: { mounts: [], options: [], net: "shared", writable: [], botId: null },
        token: null, release: () => {}, unbrokered: [], extraFds: [] };
    });
  });
  afterEach(() => { for (const id of ids.splice(0)) removeCommandCodeAccount(id); });

  it("runs each account with its own key and home, and with nothing of the server's own Command Code", async () => {
    const one = await added(A), two = await added(B);
    await forget(one.instance); await forget(two.instance);
    boxes = [];
    expect((await one.send("one")).ok).toBe(true);
    expect((await two.send("two")).ok).toBe(true);
    const [first, second] = launches();
    expect(first).toEqual({ COMMAND_CODE_API_KEY: A, HOME: commandCodeHome(one.id), USERPROFILE: commandCodeHome(one.id) });
    expect(second).toEqual({ COMMAND_CODE_API_KEY: B, HOME: commandCodeHome(two.id), USERPROFILE: commandCodeHome(two.id) });
    expect(boxes[0]).toMatchObject({ required: true, instanceHome: commandCodeHome(one.id), allowEnv: expect.arrayContaining(["COMMAND_CODE_API_KEY"]), hide: expect.arrayContaining([join(home, ".commandcode")]) });
    expect(process.env.COMMAND_CODE_API_KEY).toBe(INHERITED);
    if (process.platform !== "win32") {
      expect(statSync(commandCodeHome(one.id)).mode & 0o777).toBe(0o700);
      expect(statSync(join(commandCodeHome(one.id), "..", "account.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("signs one account out and leaves the other, and refuses the old conversations after the next sign-in", async () => {
    const one = await added(A), two = await added(B);
    const { cursor } = await one.send("one");
    await two.send("two");
    await one.instance.signOut!();
    expect(await one.send("one", { resumeCursor: cursor })).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect((await two.send("two")).ok).toBe(true);
    expect(readFileSync(join(commandCodeHome(one.id), "..", "account.json"), "utf8")).not.toContain(A);
    await signIn(one.instance, A);
    await forget(one.instance);
    expect(await one.send("one", { resumeCursor: cursor }), "a new sign-in is a new generation, even with the same key").toMatchObject(CHANGED);
    expect(launches()).toEqual([]);
    expect((await one.send("one-more")).ok).toBe(true);
  });

  it("does not let a sign-in that was under way undo a sign-out", async () => {
    const one = await added(A);
    const { flowId } = await one.instance.startAuthentication!();
    await one.instance.signOut!();
    await expect(one.instance.completeAuthentication!(flowId!, B)).rejects.toThrow("Start a new one");
    // The same from another process of this server's data folder: only the generation tells.
    const twin = await open(one.id);
    const late = await twin.instance.startAuthentication!();
    await signIn(one.instance, A);
    await one.instance.signOut!();
    await expect(twin.instance.completeAuthentication!(late.flowId!, B)).rejects.toThrow("changed during the sign-in");
    expect(await one.send("thread")).toMatchObject({ ok: false, stopReason: "auth_required" });
  });

  it("stops background text of the account at a sign-out", async () => {
    const one = await added(A);
    await one.instance.dispose();
    const slow = await open(one.id, { FAKE_ACP_MODE: "hang" });
    const text = slow.instance.generateMemoryText!("notes", { timeoutMs: 60_000 });
    const ended = expect(text).rejects.toThrow();
    await vi.waitFor(() => expect(keys()).toContain(A), { timeout: 10_000 });
    await slow.instance.signOut!();
    await ended;
  }, 20_000);

  it("stays signed out after a restart when the key could be neither overwritten nor deleted", async () => {
    const one = await added(A);
    const file = join(commandCodeHome(one.id), "..", "account.json"), kept = readFileSync(file, "utf8");
    // A folder in the file's place refuses both the write and the removal, for any user.
    vi.mocked(writeFileDurably).mockImplementation(() => { throw new Error("disk full"); });
    rmSync(file);
    mkdirSync(file);
    try {
      signOutCommandCodeAccount(one.id);
      rmSync(file, { recursive: true });
      writeFileSync(file, kept, { mode: 0o600 });
      vi.resetModules();
      vi.stubEnv("SEIRA_DATA_DIR", DATA_DIR);
      const restarted = await import("./command-code-accounts.ts");
      expect(restarted.commandCodeCredential({}, one.id)).toBeNull();
      expect(existsSync(file), "the next look deletes what the sign-out could not").toBe(false);
    } finally { vi.mocked(writeFileDurably).mockReset(); }
    const real = await vi.importActual<typeof import("../../atomic.ts")>("../../atomic.ts");
    vi.mocked(writeFileDurably).mockImplementation(real.writeFileDurably);
    await signIn(one.instance, B);
    expect((await one.send("thread")).ok).toBe(true);
  });

  it("signs out when the key cannot be overwritten", async () => {
    const one = await added(A);
    const folder = join(commandCodeHome(one.id), "..");
    vi.mocked(writeFileDurably).mockImplementationOnce(() => { throw new Error("disk full"); });
    await one.instance.signOut!();
    expect(existsSync(join(folder, "account.json")), "a write that fails still removes the key").toBe(false);
    expect(await one.send("thread")).toMatchObject({ ok: false, stopReason: "auth_required" });
  });

  it("refuses a pasted key that is no key and a folder that is a link, and closes a folder a bot opened", async () => {
    const one = await added();
    const { flowId } = await one.instance.startAuthentication!();
    for (const bad of ["", "short", "two words here", "line\nbreak-key"]) await expect(one.instance.completeAuthentication!(flowId!, bad)).rejects.toMatchObject({ status: 400 });
    await one.instance.completeAuthentication!(flowId!, `  ${A}\n`);
    await forget(one.instance);
    const account = commandCodeHome(one.id);
    if (process.platform === "win32") return;
    chmodSync(account, 0o755);
    expect((await one.send("before")).ok).toBe(true);
    expect(statSync(account).mode & 0o777).toBe(0o700);
    rmSync(record);
    renameSync(account, `${account}-moved`);
    symlinkSync(home, account);
    expect(await one.send("thread")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(launches()).toEqual([]);
    rmSync(account);
    renameSync(`${account}-moved`, account);
    expect((await one.send("thread")).ok).toBe(true);
  });

  it("starts nothing unless every bot runs in the box", async () => {
    const one = await added(A);
    await forget(one.instance);
    vi.mocked(botBox.enabled).mockReturnValue(false);
    expect(await one.send("thread")).toMatchObject({ ok: false, failure: expect.objectContaining({ text: { key: "chat.notice.commandCodeNeedsBox" } }) });
    vi.mocked(botBox.enabled).mockReturnValue(true);
    vi.mocked(botBox.wrap).mockReturnValue(null);
    await one.send("thread").catch(() => ({}));
    expect(launches(), "the spawn itself refuses too").toEqual([]);
  });

  it("deletes a removed account's key and home", async () => {
    const one = await added(A);
    await one.send("thread");
    const { flowId } = await one.instance.startAuthentication!();
    await one.instance.dispose();
    mkdirSync(join(commandCodeHome(one.id), "go", "mod"), { recursive: true });
    writeFileSync(join(commandCodeHome(one.id), "go", "mod", "file"), "");
    chmodSync(join(commandCodeHome(one.id), "go", "mod"), 0o500);
    removeCommandCodeAccount(one.id);
    await expect(one.instance.completeAuthentication!(flowId!, B)).rejects.toThrow("changed during the sign-in");
    expect(existsSync(join(commandCodeHome(one.id), ".."))).toBe(false);
    expect(readFileSync(join(DATA_DIR, "providers", "command-code", "conversations.json"), "utf8")).not.toContain(one.id);
    removeCommandCodeAccount("commandCode");
  });

  it.each([["signs out", signOutCommandCodeAccount], ["is removed", removeCommandCodeAccount]])("keeps nothing of a key in memory once its account %s", async (_when, end) => {
    const one = await added(A), two = await added(B);
    const folder = join(commandCodeHome(one.id), ".."), saved = readFileSync(join(folder, "account.json"), "utf8");
    const { digest } = commandCodeCredential({}, one.id)!;
    commandCodeCredential({}, two.id);
    const hashed = vi.mocked(scryptSync).mock.calls.length;
    commandCodeCredential({}, one.id);
    expect(vi.mocked(scryptSync).mock.calls.length, "a second look needs no hash").toBe(hashed);
    end(one.id);
    // Only a look at the same key and generation can show whether its hash was still there.
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "account.json"), saved, { mode: 0o600 });
    expect(commandCodeCredential({}, one.id)?.digest).toBe(digest);
    expect(vi.mocked(scryptSync).mock.calls.length).toBe(hashed + 1);
    commandCodeCredential({}, two.id);
    expect(vi.mocked(scryptSync).mock.calls.length, "the other account's stays").toBe(hashed + 1);
  });

  it("takes no key for an account that was removed before its first sign-in", async () => {
    const one = await added();
    const { flowId } = await one.instance.startAuthentication!();
    removeCommandCodeAccount(one.id);
    await expect(one.instance.completeAuthentication!(flowId!, A)).rejects.toThrow("This account was removed.");
    expect(existsSync(join(commandCodeHome(one.id), ".."))).toBe(false);
  });

  it("does not call an account removed while its key is still on the disk", async () => {
    const one = await added(A);
    const file = join(commandCodeHome(one.id), "..", "account.json");
    vi.mocked(writeFileDurably).mockImplementation(() => { throw new Error("disk full"); });
    rmSync(file);
    mkdirSync(file);
    try { expect(() => removeCommandCodeAccount(one.id)).toThrow(); } finally {
      const real = await vi.importActual<typeof import("../../atomic.ts")>("../../atomic.ts");
      vi.mocked(writeFileDurably).mockImplementation(real.writeFileDurably);
      rmSync(file, { recursive: true });
    }
  });

  it("says how to sign in to this account, and hides every other login from its box", async () => {
    const one = await added();
    expect(await one.send("thread")).toMatchObject({ failure: { message: expect.stringContaining("Command Code Studio") } });
    const elsewhere = join(scratch, "elsewhere");
    mkdirSync(join(elsewhere, ".commandcode"), { recursive: true });
    await open("outside-elsewhere", { [homeVar]: elsewhere });
    expect(outsideLoginPaths()).toContain(join(elsewhere, ".commandcode"));
    expect(commandCodeAccountsOf(one.id, "thread")).toEqual({});
  });
});
