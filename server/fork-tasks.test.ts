import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

let home: string;

async function freshStore() {
  home = mkdtempSync(join(tmpdir(), "seira-fork-tasks-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const { Store } = await import("./store.ts");
  return new Store(() => ({ instanceId: "claude", model: "m" }));
}

afterEach(async () => {
  const { closeMessageDb } = await import("./message-db.ts");
  closeMessageDb();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("forks a bot conversation at a completed message and keeps it after deleting the source", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const sourceThreadId = bot.threadId;
  store.appendMessage(sourceThreadId, { role: "user", kind: "text", text: "First question" });
  const answer = store.appendMessage(sourceThreadId, { role: "bot", kind: "text", text: "First answer" });
  const expectedHistory = store.activePath(sourceThreadId).map((message) => [message.id, message.text]);
  store.appendMessage(sourceThreadId, { role: "user", kind: "text", text: "Unrelated follow-up" });

  const fork = store.forkTask(bot.id, sourceThreadId, answer.id);
  expect(fork).toMatchObject({ origin: { threadId: sourceThreadId, messageId: answer.id }, unread: false, lastReadMessageId: answer.id });
  expect(store.bot(bot.id)?.threadId).toBe(sourceThreadId);
  expect(store.activePath(fork!.threadId).map((message) => [message.id, message.text])).toEqual(expectedHistory);

  store.appendMessage(sourceThreadId, { role: "bot", kind: "text", text: "Source changed" });
  store.patchMessage(sourceThreadId, answer.id, { text: "Edited after the fork" });
  expect(store.activePath(fork!.threadId).map((message) => [message.id, message.text])).toEqual(expectedHistory);
  const nested = store.forkTask(bot.id, fork!.threadId, answer.id);
  expect(nested?.origin).toEqual({ threadId: fork!.threadId, messageId: answer.id });
  store.deleteTask(bot.id, sourceThreadId);
  expect(store.taskByThread(bot.id, fork!.threadId)).toBeTruthy();
  expect(store.activePath(fork!.threadId).map((message) => [message.id, message.text])).toEqual(expectedHistory);
  store.appendMessage(fork!.threadId, { role: "user", kind: "text", text: "Independent follow-up" });
  expect(store.activePath(fork!.threadId).at(-1)?.text).toBe("Independent follow-up");
  const { closeMessageDb } = await import("./message-db.ts");
  closeMessageDb();
  const { Store } = await import("./store.ts");
  const reopened = new Store(() => ({ instanceId: "claude", model: "m" }));
  expect(reopened.taskByThread(bot.id, fork!.threadId)?.origin).toEqual({ threadId: sourceThreadId, messageId: answer.id });
  expect(reopened.activePath(fork!.threadId).map((message) => message.text)).toEqual([...expectedHistory.map(([, text]) => text), "Independent follow-up"]);
});

it("forks a room conversation into a normal room task", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const room = store.createGroup("Review", [bot.id]);
  const sourceThreadId = room.threadId;
  const anchor = store.appendMessage(sourceThreadId, { role: "user", kind: "text", text: "Review this" });
  const reply = store.appendMessage(sourceThreadId, { role: "bot", kind: "text", text: "Review complete" });

  const fork = store.forkGroupTask(room.id, sourceThreadId, anchor.id);
  expect(fork?.origin).toEqual({ threadId: sourceThreadId, messageId: anchor.id });
  expect(fork?.lastReadMessageId).toBe(anchor.id);
  expect(store.group(room.id)?.threadId).toBe(sourceThreadId);
  expect(store.groupTasks(room.id).map((task) => task.threadId)).toContain(fork!.threadId);
  expect(store.activePath(fork!.threadId).map((message) => message.id)).toEqual([anchor.id]);
  const replyFork = store.forkGroupTask(room.id, sourceThreadId, reply.id);
  expect(store.activePath(replyFork!.threadId).map((message) => message.id)).toEqual([anchor.id, reply.id]);
  expect(store.forkGroupTask(room.id, sourceThreadId, "missing")).toBeNull();
  store.deleteGroupTask(room.id, sourceThreadId);
  expect(store.groupTaskByThread(room.id, fork!.threadId)).toBeTruthy();
});

it("keeps a background room fork unread when the shown conversation is read", async () => {
  const store = await freshStore();
  const room = store.createGroup("Review", [store.createBot().id]);
  const anchor = store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Review this" });
  const fork = store.forkGroupTask(room.id, room.threadId, anchor.id)!;
  store.markGroupThreadUnread(room.id, fork.threadId, true);
  expect(store.groupTaskByThread(room.id, fork.threadId)?.unread).toBe(true);
  store.markGroupThreadUnread(room.id, room.threadId, false);
  expect(store.group(room.id)?.unread).toBe(true);
  expect(store.groupTaskByThread(room.id, fork.threadId)?.unread).toBe(true);
  store.markGroupThreadUnread(room.id, fork.threadId, false);
  expect(store.group(room.id)?.unread).toBe(false);
  store.switchGroupTask(room.id, fork.threadId);
  expect(store.group(room.id)?.lastReadMessageId).toBe(anchor.id);
});

it("keeps the source thread's effective permissions without inheriting a pending elevation", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const anchor = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Restricted work" });
  store.patchTask(bot.id, bot.threadId, { approvalMode: "custom", autoApprove: false, alwaysAllow: ["provider-tool:example"], outside: true, botApi: true, whatsapp: true });
  const restricted = store.forkTask(bot.id, bot.threadId, anchor.id)!;
  expect(restricted).toMatchObject({ approvalMode: "custom", autoApprove: false, alwaysAllow: ["provider-tool:example"], outside: true, botApi: true, whatsapp: true });
  expect(restricted.alwaysAllow).not.toBe(store.taskByThread(bot.id, bot.threadId)?.alwaysAllow);

  store.bot(bot.id)!.approvalGrant = {
    requestId: "pending", mode: "full", phase: "prepared", threadId: bot.threadId, threadOnly: true,
  };
  const pending = store.forkTask(bot.id, bot.threadId, anchor.id)!;
  expect(pending).toMatchObject({ approvalMode: "ask", autoApprove: false });
  expect(store.projectBotForTask(bot.id, pending.threadId)?.approvalGrant).toBeUndefined();
});

it("preserves an explicit no-folder choice when forking a bot conversation", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const anchor = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "No working folder" });
  store.patchTask(bot.id, bot.threadId, { cwd: null });
  const fork = store.forkTask(bot.id, bot.threadId, anchor.id)!;
  expect(fork.cwd).toBeNull();
  expect(store.taskByThread(bot.id, fork.threadId)?.cwd).toBeNull();
  expect(store.pinTaskCwd(bot.id, fork.threadId, join(home, "available-folder"))).toBeNull();
});

it("removes copied history when registering the fork fails", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const anchor = store.appendMessage(bot.threadId, { role: "user", kind: "text", text: "Keep this atomic" });
  const { createBotFork } = await import("./store-forks.ts");
  const { readMessage } = await import("./message-db.ts");
  let importedThreadId = "";
  expect(() => createBotFork(bot, store.activeTask(bot.id)!, store.activePath(bot.threadId), anchor.id,
    { mode: "ask", alwaysAllow: [] }, (task) => {
      importedThreadId = task.threadId;
      throw new Error("registry unavailable");
    })).toThrow("registry unavailable");
  expect(importedThreadId).not.toBe("");
  expect(readMessage(importedThreadId, anchor.id)).toBeNull();
  expect(store.taskByThread(bot.id, importedThreadId)).toBeUndefined();
});

it("names a fork New fork until the first message sent in it", async () => {
  const store = await freshStore();
  const bot = store.createBot();
  const room = store.createGroup("Review", [bot.id]);
  const answer = store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "A long answer the fork starts from" });
  const anchor = store.appendMessage(room.threadId, { role: "user", kind: "text", text: "Review this" });
  const fork = store.forkTask(bot.id, bot.threadId, answer.id)!;
  const roomFork = store.forkGroupTask(room.id, room.threadId, anchor.id)!;
  expect([fork.title, roomFork.title]).toEqual(["New fork", "New fork"]);

  expect(store.titleTaskFromFirstMessage(bot.id, "Try the other library", fork.threadId)?.title).toBe("Try the other library");
  expect(store.titleGroupTaskFromFirstMessage(room.id, "Check the tests too", roomFork.threadId)?.title).toBe("Check the tests too");
  expect(store.titleTaskFromFirstMessage(bot.id, "A later message", fork.threadId)).toBeNull();
});

it("keeps a fork and a continued chat on the Command Code account the source ran on", async () => {
  const store = await freshStore();
  const accounts = await import("./drivers/acp/command-code-accounts.ts");
  const { continueThread } = await import("./thread-handoff.ts");
  const bot = store.createBot(), source = bot.threadId;
  store.appendMessage(source, { role: "user", kind: "text", text: "Question" });
  const answer = store.appendMessage(source, { role: "bot", kind: "text", text: "Answer" });
  accounts.bindCommandCodeAccount("commandCode", source, "", "account-a");
  const fork = store.forkTask(bot.id, source, answer.id)!;
  expect(accounts.commandCodeAccountsOf("commandCode", fork.threadId)).toEqual({ "": "account-a" });
  const next = store.createTask(bot.id)!;
  continueThread(store, bot.id, source, next);
  expect(accounts.commandCodeAccountsOf("commandCode", next.threadId)).toEqual({ "": "account-a" });

  const room = store.createGroup("Review", [bot.id]);
  const line = store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Done" });
  accounts.bindCommandCodeAccount("commandCode", room.threadId, "", "account-b");
  const roomFork = store.forkGroupTask(room.id, room.threadId, line.id)!;
  expect(accounts.commandCodeAccountsOf("commandCode", roomFork.threadId)).toEqual({ "": "account-b" });
});
