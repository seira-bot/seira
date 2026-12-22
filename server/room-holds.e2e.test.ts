import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const HELD = (name: string) => `${name} is held (stopped by you) — @mention it or say resume`;

let child: ChildProcess;
let home = "";
let data = "";
let base = "";
let stderr = "";
let slowGate = "";
let turnDumps = "";

type StateMessage = {
  id: string;
  kind: string;
  role?: string;
  text?: string;
  turnTerminal?: boolean;
  from?: { botId?: string; name?: string };
  tool?: { name?: string; ok?: boolean };
};

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};

const fixture = (displayName: string, environment: Record<string, string>) => ({
  driver: "claudeAgent",
  displayName,
  environment,
  config: { cli: FAKE_CLAUDE },
});

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "seira-room-holds-"));
  data = join(home, ".seira");
  const staticDir = join(home, "static");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Room holds test</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body{}");
  slowGate = join(home, "slow-finish");
  turnDumps = join(home, "turn-dumps");
  mkdirSync(turnDumps);
  writeFileSync(join(data, "config.json"), JSON.stringify({
    instances: {
      // Holds its turn open until the gate file exists; its closing reply echoes the prompt it was given.
      patient: fixture("Patient fixture", { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: slowGate }),
      quick: fixture("Quick fixture", { FAKE_CLAUDE_MODE: "happy" }),
      recorded: fixture("Recorded fixture", { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP_DIR: turnDumps }),
      // a working note that names a teammate, then the actual answer
      narrator: fixture("Narrating fixture", {
        FAKE_CLAUDE_MODE: "happy",
        FAKE_CLAUDE_REPLIES: JSON.stringify([["Let me check with @Ann later.", "All done here."]]),
        FAKE_CLAUDE_REPLY_STATE: join(home, "narrator-replies.txt"),
      }),
      // a turn that ends on "(pass)", then the re-ask's answer
      passer: fixture("Passing fixture", {
        FAKE_CLAUDE_MODE: "happy",
        FAKE_CLAUDE_REPLIES: JSON.stringify(["(pass)", "Result: the title is fixed."]),
        FAKE_CLAUDE_REPLY_STATE: join(home, "passer-replies.txt"),
      }),
    },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      SEIRA_PORT: String(port),
      SEIRA_WEBHOOK_PORT: String(port + 1),
      SEIRA_STATIC_DIR: staticDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {
    }
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 30_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

const createBot = async (name: string, instanceId: string) =>
  (await api("POST", "/api/bots", {
    name,
    modelSelection: { instanceId, model: "claude-sonnet-5" },
    requireAvailableModel: true,
  })).body.bot;

const createRoom = async (name: string, memberIds: string[], defaultResponder: unknown) =>
  (await api("POST", "/api/groups", { name, memberIds, setup: { bulletin: "", defaultResponder } })).body.group;

const snapshot = async (groupId: string) => {
  const state = (await api("GET", "/api/bots?messages=60")).body;
  const room = state.groups.find((group: { id: string }) => group.id === groupId);
  const messages: StateMessage[] = room?.messages ?? [];
  return { state, room, messages };
};

const send = async (roomId: string, text: string) =>
  expect((await api("POST", `/api/groups/${roomId}/messages`, { text })).status).toBe(202);

const botTexts = (messages: StateMessage[], botId: string) =>
  messages.filter((message) => message.kind === "text" && message.role === "bot" && message.from?.botId === botId);

const chips = (messages: StateMessage[], name: string) =>
  messages.filter((message) => message.kind === "activity" && message.tool?.name === name);

const cleanup = async (roomId: string | undefined, botIds: string[]) => {
  writeFileSync(slowGate, "cleanup");
  if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
  if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
  for (const botId of botIds) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
};

describe("stop @Bot holds one room member", { timeout: 60_000 }, () => {
  it("ends that member's turn, skips it on every route, saves the hold, and brings it back with what it missed", async () => {
    const ann = await createBot("Ann", "quick");
    const bee = await createBot("Bee", "patient");
    const room = await createRoom("Hold room", [ann.id, bee.id], { kind: "everyone" });
    try {
      rmSync(slowGate, { force: true });
      await send(room.id, "@Bee start the long job");
      await expect.poll(async () => (await snapshot(room.id)).room?.busyBotId, { timeout: 15_000 }).toBe(bee.id);

      await send(room.id, "stop @Bee");
      await expect.poll(async () => {
        const { room: current, messages } = await snapshot(room.id);
        return {
          held: Object.keys(current?.holds ?? {}),
          working: current?.working,
          heldChips: chips(messages, HELD("Bee")).length,
          annSpoke: botTexts(messages, ann.id).length > 0,
        };
      }, { timeout: 15_000 }).toEqual({ held: [bee.id], working: false, heldChips: 1, annSpoke: false });

      await send(room.id, "Hello team");
      await expect.poll(async () => {
        const { room: current, messages } = await snapshot(room.id);
        return { working: current?.working, ann: botTexts(messages, ann.id).length, heldChips: chips(messages, HELD("Bee")).length };
      }, { timeout: 15_000 }).toEqual({ working: false, ann: 1, heldChips: 1 });
      const beforeResume = await snapshot(room.id);
      const beeTextsWhileHeld = botTexts(beforeResume.messages, bee.id).length;

      const saved = JSON.parse(readFileSync(join(data, "groups.json"), "utf8"));
      const savedRoom = saved.find((group: { id: string }) => group.id === room.id);
      expect(Object.keys(savedRoom.holds)).toEqual([bee.id]);
      expect(savedRoom.heldMessages[bee.id]).toHaveLength(1);

      writeFileSync(slowGate, "finish");
      await send(room.id, "@Bee resume");
      await expect.poll(async () => {
        const { room: current, messages } = await snapshot(room.id);
        const latest = botTexts(messages, bee.id).at(-1)?.text ?? "";
        return {
          working: current?.working,
          held: Object.keys(current?.holds ?? {}),
          beeSpoke: botTexts(messages, bee.id).length > beeTextsWhileHeld,
          replayed: latest.includes("While you were held") && latest.includes("Hello team"),
        };
      }, { timeout: 15_000 }).toEqual({ working: false, held: [], beeSpoke: true, replayed: true });
      expect((await snapshot(room.id)).room?.heldMessages?.[bee.id]).toBeUndefined();
    } finally {
      await cleanup(room?.id, [ann.id, bee.id]);
    }
  });

  it("holds and releases one member from its own control", async () => {
    const ann = await createBot("Ann", "quick");
    const bee = await createBot("Bee", "quick");
    const room = await createRoom("Control room", [ann.id, bee.id], { kind: "member", botId: bee.id });
    try {
      const held = await api("POST", `/api/groups/${room.id}/holds`, { botId: bee.id, held: true });
      expect(held.status).toBe(200);
      expect(Object.keys(held.body.group.holds)).toEqual([bee.id]);
      await send(room.id, "Anyone there?");
      await expect.poll(async () => chips((await snapshot(room.id)).messages, HELD("Bee")).length, { timeout: 15_000 }).toBe(1);
      const { messages } = await snapshot(room.id);
      expect(botTexts(messages, bee.id)).toHaveLength(0);
      expect(botTexts(messages, ann.id)).toHaveLength(0);

      expect((await api("POST", `/api/groups/${room.id}/holds`, { botId: "nobody", held: true })).status).toBe(404);
      expect((await api("POST", `/api/groups/${room.id}/holds`, { botId: bee.id })).status).toBe(400);
      const released = await api("POST", `/api/groups/${room.id}/holds`, { botId: bee.id, held: false });
      expect(released.body.group.holds).toEqual({});
      await send(room.id, "Now?");
      await expect.poll(async () => botTexts((await snapshot(room.id)).messages, bee.id).length, { timeout: 15_000 }).toBe(1);
    } finally {
      await cleanup(room?.id, [ann.id, bee.id]);
    }
  });
});

describe("a group mention tells the sender who it skipped", { timeout: 60_000 }, () => {
  const notices = (messages: StateMessage[]) =>
    messages.filter((message) => message.tool?.name?.startsWith("notice: Skipped by the group mention")).map((message) => message.tool!.name);

  it("names archived, paused and stopped members in one notice, wakes none of them, and keeps the notice from the bots", async () => {
    const ann = await createBot("Ann", "recorded");
    const bee = await createBot("Bee", "recorded");
    const cy = await createBot("Cy", "recorded");
    const dot = await createBot("Dot", "recorded");
    const zed = await createBot("Zed", "recorded");
    const outsider = await createBot("Outsider", "recorded");
    const everyone = [ann, bee, cy, dot, zed, outsider];
    let room: { id: string } | undefined;
    try {
      for (const bot of [ann, bee, cy, dot, outsider]) {
        expect((await api("PATCH", `/api/bots/${bot.id}`, { section: "Operations" })).status).toBe(200);
      }
      room = await createRoom("Skip room", [ann.id, bee.id, cy.id, dot.id, zed.id], { kind: "mentions" });
      const roomId = room!.id;
      for (const bot of [dot, zed, outsider]) expect((await api("PATCH", `/api/bots/${bot.id}`, { hidden: true })).status).toBe(200);
      expect((await api("POST", "/api/paused", { kind: "bot", id: cy.id, paused: true })).status).toBe(200);
      expect((await api("POST", `/api/groups/${roomId}/holds`, { botId: bee.id, held: true })).status).toBe(200);

      const settled = async () => {
        const { room: current, messages } = await snapshot(roomId);
        return {
          working: current?.working,
          notices: notices(messages),
          heldChips: chips(messages, HELD("Bee")).length,
          spoke: everyone.filter((bot) => botTexts(messages, bot.id).length).map(({ name }) => name),
        };
      };
      const department = "notice: Skipped by the group mention: Dot (archived); Cy (paused); Bee (stopped in this room).";
      await send(roomId, "@Operations status?");
      await expect.poll(settled, { timeout: 15_000 }).toEqual({ working: false, notices: [department], heldChips: 0, spoke: ["Ann"] });

      await send(roomId, "@Ann anything else?");
      await expect.poll(async () => botTexts((await snapshot(roomId)).messages, ann.id).length, { timeout: 15_000 }).toBe(2);
      await expect.poll(settled, { timeout: 15_000 }).toEqual({ working: false, notices: [department], heldChips: 0, spoke: ["Ann"] });

      await send(roomId, "@room good morning");
      await expect.poll(settled, { timeout: 15_000 }).toEqual({
        working: false,
        notices: [department, "notice: Skipped by the group mention: Dot, Zed (archived); Cy (paused)."],
        heldChips: 0,
        spoke: ["Ann", "Bee"],
      });

      const turns = readdirSync(turnDumps).map((file) => readFileSync(join(turnDumps, file), "utf8"));
      expect(turns).toHaveLength(4);
      expect(turns.filter((turn) => turn.includes("@Operations status?")).length).toBeGreaterThan(0);
      expect(turns.filter((turn) => turn.includes("Skipped by"))).toEqual([]);
    } finally {
      await api("POST", "/api/paused", { kind: "bot", id: cy.id, paused: false }).catch(() => undefined);
      await cleanup(room?.id, everyone.map((bot) => bot.id));
    }
  });
});

describe("a member's room reply is its final message", { timeout: 60_000 }, () => {
  it("keeps working notes out of the reply: a teammate named in one is not summoned", async () => {
    const nora = await createBot("Nora", "narrator");
    const ann = await createBot("Ann", "quick");
    const room = await createRoom("Notes room", [nora.id, ann.id], { kind: "member", botId: nora.id });
    try {
      await send(room.id, "How is it going?");
      await expect.poll(async () => {
        const { room: current, messages } = await snapshot(room.id);
        return { working: current?.working, final: botTexts(messages, nora.id).find((message) => message.turnTerminal)?.text };
      }, { timeout: 15_000 }).toEqual({ working: false, final: "All done here." });
      const { messages } = await snapshot(room.id);
      const nora_ = botTexts(messages, nora.id);
      expect(nora_.map((message) => [message.text, Boolean(message.turnTerminal)])).toEqual([
        ["Let me check with @Ann later.", false],
        ["All done here.", true],
      ]);
      expect(botTexts(messages, ann.id)).toHaveLength(0);
    } finally {
      await cleanup(room?.id, [nora.id, ann.id]);
    }
  });

  it("re-asks once for a short result when a turn ends without one", async () => {
    const pat = await createBot("Pat", "passer");
    const ann = await createBot("Ann", "quick");
    const room = await createRoom("Pass room", [pat.id, ann.id], { kind: "member", botId: pat.id });
    try {
      await send(room.id, "Did the title get fixed?");
      await expect.poll(async () => {
        const { room: current, messages } = await snapshot(room.id);
        return {
          working: current?.working,
          chip: chips(messages, "Pat finished without a summary — asking for a short result").length,
          final: botTexts(messages, pat.id).at(-1)?.text,
        };
      }, { timeout: 15_000 }).toEqual({ working: false, chip: 1, final: "Result: the title is fixed." });
      expect(botTexts((await snapshot(room.id)).messages, ann.id)).toHaveLength(0);
    } finally {
      await cleanup(room?.id, [pat.id, ann.id]);
    }
  });
});
