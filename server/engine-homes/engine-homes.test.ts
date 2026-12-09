import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Audience } from "../audience.ts";
import type { ProviderInstance } from "../contracts.ts";
import { spawnCli } from "../procs.ts";
import { EngineHomes, engineHomes, withEngineHomes } from "./engine-homes.ts";
import { audienceHome } from "./layout.ts";

const posix = describe.skipIf(process.platform === "win32");
let root = "", home = "", dataDir = "";
const audiences: Record<string, Audience> = { "t-bob": "member:p_bob", "t-owner": "member:p_olive", "t-main": "team" };
const setup = () => ({ dataDir, serverHome: home, audienceOf: (threadId: string) => audiences[threadId] ?? "team", threads: () => [], log: () => {} });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seira-engine-homes-"));
  home = join(root, "home");
  dataDir = join(home, ".seira");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "tok-1" } }));
});
afterEach(() => {
  engineHomes.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("engine homes at run time", () => {
  it("change nothing off a Team Cloud: no home for any spawn, and adapters are not wrapped", () => {
    const homes = new EngineHomes();
    expect(homes.within("t-bob", () => homes.forSpawn({ HOME: home }))).toBeNull();
    expect(homes.within("t-bob", () => homes.scope())).toBeNull();
    const adapter = { sendTurn: async () => ({ turnId: "x" }) };
    const instance = { adapter } as unknown as ProviderInstance;
    expect(withEngineHomes(instance, homes).adapter).toBe(adapter);
  });

  it("name every place an engine can run from: the server's HOME alone off a Team Cloud, each audience's home on one", () => {
    const homes = new EngineHomes();
    const env = { HOME: home };
    expect(homes.everyHome(env)).toEqual([env]);
    homes.start(setup());
    const memberHome = audienceHome(dataDir, "member:p_bob");
    mkdirSync(memberHome, { recursive: true });
    expect(homes.everyHome(env)).toEqual([env, expect.objectContaining({ HOME: memberHome })]);
  });

  it("on a Team Cloud give a conversation's spawns its audience's home, made private, with the team's sign-in in it", () => {
    const homes = new EngineHomes();
    homes.start(setup());
    expect(homes.forSpawn({ HOME: home })).toBeNull();
    const homed = homes.within("t-bob", () => homes.forSpawn({ HOME: home, PATH: "/usr/bin" }))!;
    const bob = audienceHome(dataDir, "member:p_bob");
    expect(homed.env).toEqual({ HOME: bob, PATH: "/usr/bin" });
    if (process.platform !== "win32") expect(statSync(bob).mode & 0o077).toBe(0);
    expect(JSON.parse(readFileSync(join(bob, ".claude", ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("tok-1");
    expect(homes.within("t-owner", () => homes.forSpawn({ HOME: home }))!.home).toBe(audienceHome(dataDir, "member:p_olive"));
    expect(homes.within("t-bob", () => homes.scope())).not.toBe(homes.within("t-owner", () => homes.scope()));
    expect(existsSync(join(dataDir, "engine-homes", ".migrated"))).toBe(true);
  });

  it("wrap every turn, keep-warm ping and warm summary in its conversation", async () => {
    const homes = new EngineHomes();
    homes.start(setup());
    const seen: Array<string | null> = [];
    const instance = withEngineHomes({ adapter: {
      sendTurn: async () => { await new Promise((resolve) => setTimeout(resolve, 1)); seen.push(homes.scope()); return { turnId: "x" }; },
      cacheKeepWarm: {
        ping: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; }, hold: () => false,
        compact: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; },
      },
    } } as unknown as ProviderInstance, homes);
    await instance.adapter.sendTurn({ threadId: "t-bob", text: "hi" });
    await instance.adapter.cacheKeepWarm!.ping("t-main");
    await instance.adapter.cacheKeepWarm!.compact!("t-owner", { instructions: "" });
    expect(seen).toEqual([expect.stringMatching(/^member-[0-9a-f]{16}$/), "team", expect.stringMatching(/^member-[0-9a-f]{16}$/)]);
    expect(seen[2]).not.toBe(seen[0]);
  });
});

describe("a home for each bot in a conversation a limited member reads", () => {
  const limited = new Set(["t-bob", "t-main", "t-room"]);
  const bots: Record<string, string> = { "t-bob": "scout", "t-main": "scout" };
  const split = (on: (threadId: string) => boolean = (threadId) => limited.has(threadId), withBotOf = true) => {
    const homes = new EngineHomes();
    homes.start({ ...setup(), audienceOf: (threadId) => (threadId === "t-room" ? "room:r1" : audiences[threadId] ?? "team"), botHome: on, ...(withBotOf ? { botOf: (threadId: string) => bots[threadId] } : {}) });
    return homes;
  };
  const homeFor = (homes: EngineHomes, threadId: string, botId?: string) => homes.within(threadId, () => homes.forSpawn({ HOME: home })!.home, botId);

  it("gives two bots in one conversation two homes, and each bot the same home every time", () => {
    const homes = split();
    const a = homeFor(homes, "t-main", "scout"), b = homeFor(homes, "t-main", "ledger");
    expect(a).not.toBe(b);
    expect(a).toBe(audienceHome(dataDir, "team", "scout"));
    expect(a).toMatch(/team-[0-9a-f]{8}$/);
    expect(homeFor(homes, "t-main", "scout")).toBe(a);
    expect(homeFor(homes, "t-bob", "scout")).toMatch(/member-[0-9a-f]{16}-[0-9a-f]{8}$/);
  });

  it("keeps the audience's one home when the conversation needs no split", () => {
    const homes = split(() => false);
    expect(homeFor(homes, "t-main", "scout")).toBe(audienceHome(dataDir, "team"));
    expect(homeFor(homes, "t-main", "ledger")).toBe(audienceHome(dataDir, "team"));
  });

  it("never splits a room's home", () => {
    const homes = split();
    expect(homeFor(homes, "t-room", "scout")).toBe(audienceHome(dataDir, "room:r1"));
    expect(homeFor(homes, "t-room", "ledger")).toBe(audienceHome(dataDir, "room:r1"));
  });

  it("names the owner for a call without a bot (a ping), and never falls back to the shared home", () => {
    const homes = split();
    expect(homeFor(homes, "t-main")).toBe(audienceHome(dataDir, "team", "scout"));
    const blind = split((threadId) => limited.has(threadId), false);
    const fallback = homeFor(blind, "t-main");
    expect(fallback).toBe(audienceHome(dataDir, "team", "thread:t-main"));
    expect(fallback).not.toBe(audienceHome(dataDir, "team"));
  });

  it("runs a keep-warm ping and a warm summary in the home of the bot they name", async () => {
    const homes = split();
    const seen: Array<string | null> = [];
    const instance = withEngineHomes({ adapter: {
      sendTurn: async () => ({ turnId: "x" }),
      cacheKeepWarm: {
        ping: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; }, hold: () => false,
        compact: async () => { seen.push(homes.scope()); return { ok: false, reason: "test" }; },
      },
    } } as unknown as ProviderInstance, homes);
    await instance.adapter.cacheKeepWarm!.ping("t-main", { botId: "ledger" });
    await instance.adapter.cacheKeepWarm!.compact!("t-main", { instructions: "", botId: "ledger" });
    const ledger = homes.within("t-main", () => homes.scope(), "ledger");
    expect(seen).toEqual([ledger, ledger]);
    expect(ledger).not.toBe(homes.within("t-main", () => homes.scope(), "scout"));
  });

  it("gives scope() the key of the home that forSpawn uses", () => {
    const homes = split();
    for (const [thread, bot] of [["t-main", "scout"], ["t-main", "ledger"], ["t-main", undefined], ["t-bob", "scout"], ["t-room", "scout"]] as const) {
      const key = homes.within(thread, () => homes.scope(), bot);
      expect(homeFor(homes, thread, bot).endsWith(`/${key}`)).toBe(true);
    }
    expect(homes.within("t-main", () => homes.scope(), "scout")).not.toBe(homes.within("t-main", () => homes.scope(), "ledger"));
  });

  it("lists the split homes among every home", () => {
    const homes = split();
    const a = homeFor(homes, "t-main", "scout");
    expect(homes.everyHome({ HOME: home })).toEqual([{ HOME: home }, expect.objectContaining({ HOME: a })]);
  });
});

posix("a bot's engine spawned on a Team Cloud", () => {
  const homeOf = (owner: "bot" | "seira", options: { engineHome?: boolean } = {}) => new Promise<string>((resolve, reject) => {
    const child = spawnCli("/bin/sh", ["-c", 'printf %s "$HOME"'], { env: { PATH: "/usr/bin:/bin", HOME: home }, stdio: ["ignore", "pipe", "pipe"], ...options }, owner);
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.once("error", reject);
    child.once("close", () => resolve(out));
  });

  it("runs in its conversation's engine home; the server's own spawns keep the server's HOME", async () => {
    engineHomes.start(setup());
    expect(await engineHomes.within("t-bob", () => homeOf("bot"))).toBe(audienceHome(dataDir, "member:p_bob"));
    expect(await engineHomes.within("t-main", () => homeOf("bot"))).toBe(audienceHome(dataDir, "team"));
    expect(await engineHomes.within("t-bob", () => homeOf("seira"))).toBe(home);
    expect(await engineHomes.within("t-bob", () => homeOf("seira", { engineHome: true }))).toBe(audienceHome(dataDir, "member:p_bob"));
    expect(await homeOf("bot")).toBe(home);
    engineHomes.stop();
    expect(await engineHomes.within("t-bob", () => homeOf("bot"))).toBe(home);
  });
});
