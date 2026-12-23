import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR, ensureDirs } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { appendUsage } from "./usage-ledger.ts";

const FOLDER = join(DATA_DIR, "providers", "command-code");
const CONFIGS = { commandCode: { driver: "commandCodeAgent" }, claude: { driver: "claude" } };

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  ensureDirs();
  vi.resetModules();
});

async function start() {
  const { Store } = await import("./store.ts");
  const { startFresh } = await import("./fresh-start.ts");
  const { trackCommandCodeHistory } = await import("./command-code-history.ts");
  const accounts = await import("./drivers/acp/command-code-accounts.ts");
  const store = new Store(() => ({ instanceId: "claude", model: "m" }));
  const chat = (more: object = {}, instanceId = "claude") => {
    const bot = store.createBot({ name: "Ava", description: "" }, { seedMessages: false });
    bot.modelSelection = { instanceId, model: "m" };
    store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "earlier" });
    store.patchTask(bot.id, bot.threadId, more);
    return bot;
  };
  const track = () => trackCommandCodeHistory(store, DATA_DIR, CONFIGS);
  const of = (threadId: string) => accounts.commandCodeAccountsOf("commandCode", threadId);
  return { store, startFresh, chat, track, of, accounts };
}

it("marks the conversations that ran on Command Code before accounts were kept, and only those", async () => {
  const { store, startFresh, chat, track, of } = await start();
  const cursor = chat({ resumeCursors: { commandCode: "s" }, lastInstanceId: "claude" });
  const last = chat({ lastInstanceId: "commandCode" });
  const unknown = chat({}, "commandCode");
  const booked = chat({ lastInstanceId: "claude" });
  const other = chat({ lastInstanceId: "claude" });
  const split = chat({ lastInstanceId: "commandCode" });
  await appendUsage(DATA_DIR, { botId: "gone", botName: "Ava", threadId: "deleted-chat", instanceId: "commandCode", driverKind: "commandCodeAgent",
    model: "m", input: 1, output: 1, costUsd: null, trigger: { kind: "owner" } } as never);
  const binned = chat({ lastInstanceId: "commandCode" }), trashed = { id: binned.id, threadId: binned.threadId };
  const kept = startFresh(store, trashed.id, trashed.threadId)!;
  store.trashTasks(trashed.id, [trashed.threadId]);
  const divider = startFresh(store, split.id, split.threadId)!;
  const room = store.createGroup("Review", [unknown.id]), quiet = store.createGroup("Other", [other.id]);
  for (const group of [room, quiet]) store.appendMessage(group.threadId, { role: "user", kind: "text", text: "earlier" });
  await appendUsage(DATA_DIR, { botId: booked.id, botName: "Ava", threadId: booked.threadId, instanceId: "commandCode", driverKind: "commandCodeAgent",
    model: "m", input: 1, output: 1, costUsd: null, trigger: { kind: "owner" } } as never);
  track();
  for (const bot of [cursor, last, unknown, booked]) expect(of(bot.threadId)).toEqual({ "": "untracked" });
  expect(of(split.threadId)).toEqual({ "": "untracked", [divider.id]: "untracked" });
  expect(of(room.threadId)).toEqual({ "": "untracked" });
  expect(of(trashed.threadId)).toEqual({ "": "untracked", [kept.id]: "untracked" });
  expect(of("deleted-chat")).toEqual({ "": "untracked" });
  expect(of(other.threadId)).toEqual({});
  expect(of(quiet.threadId)).toEqual({});
});

it("looks once, and again only when the file is damaged", async () => {
  const first = await start();
  first.track();
  const later = first.chat({ lastInstanceId: "commandCode" });
  first.track();
  expect(first.of(later.threadId)).toEqual({});
  writeFileSync(join(FOLDER, "conversations.json"), '{"commandCode/x": {"": "0123456789abcdef');
  vi.resetModules();
  const again = await start();
  const seen = () => again.of(later.threadId);
  expect(seen).toThrow("Seira cannot read which Command Code account");
  expect(seen).not.toThrow("0123456789abcdef");
  again.track();
  expect(seen()).toEqual({ "": "untracked" });
  expect(existsSync(join(FOLDER, "conversations.json.damaged"))).toBe(true);
});

it("starts no turn on a guess when the first look fails", async () => {
  const { accounts, of } = await start();
  mkdirSync(FOLDER, { recursive: true });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
  accounts.trackCommandCodeAccounts(() => { throw new Error("no store"); });
  expect(() => of("thread")).toThrow("Seira cannot read which Command Code account");
  quiet.mockRestore();
});
