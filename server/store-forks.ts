import type { GroupTask as GroupTaskRecord } from "../shared/wire.ts";
import { newId } from "./contracts.ts";
import { carryCommandCodeAccounts } from "./drivers/acp/command-code-accounts.ts";
import * as mdb from "./message-db.ts";
import type { BotRecord, Message, TaskRecord } from "./store.ts";
import { buildTask } from "./task-record.ts";
import { UNTITLED_FORK } from "./thread-title.ts";
import type { ApprovalMode } from "../shared/approval-mode.ts";

function forkHistory(path: Message[], messageId: string): Message[] | null {
  const anchor = path.findIndex((message) => message.id === messageId);
  if (anchor < 0 || path[anchor]?.kind !== "text" || !["user", "bot"].includes(path[anchor]!.role)) return null;
  return path.slice(0, anchor + 1).map(({ tracking: _tracking, ...message }) => structuredClone(message)); // the fork is not tracked
}

function registerImportedFork<T extends { threadId: string }>(task: T, history: Message[], messageId: string,
  register: (task: T) => void): void {
  mdb.importThread(task.threadId, history, messageId);
  try {
    register(task);
  } catch (error) {
    try { mdb.deleteThread(task.threadId); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "could not roll back the imported fork");
    }
    throw error;
  }
}

export function createGroupFork(source: GroupTaskRecord, path: Message[], messageId: string,
  register: (task: GroupTaskRecord) => void): GroupTaskRecord | null {
  const history = forkHistory(path, messageId);
  if (!history) return null;
  const createdAt = Date.now();
  const task: GroupTaskRecord = {
    threadId: newId(),
    title: UNTITLED_FORK,
    createdAt,
    updatedAt: createdAt,
    origin: { threadId: source.threadId, messageId },
    lastReadMessageId: messageId,
    ...(source.pinnedCwd !== undefined ? { pinnedCwd: source.pinnedCwd } : {}),
  };
  carryCommandCodeAccounts(source.threadId, task.threadId);
  registerImportedFork(task, history, messageId, register);
  return task;
}

export function createBotFork(bot: BotRecord, source: TaskRecord, path: Message[], messageId: string,
  approval: { mode: ApprovalMode; alwaysAllow: string[] },
  register: (task: TaskRecord) => void): TaskRecord | null {
  const history = forkHistory(path, messageId);
  if (!history) return null;
  const task = buildTask(bot, UNTITLED_FORK, source.projectId, undefined,
    undefined, source.modelSelection, source.cwd);
  // A fork starts with the source's effective permissions, including an Ask mask for an unconfirmed grant.
  task.approvalMode = approval.mode;
  task.autoApprove = approval.mode === "auto";
  task.alwaysAllow = structuredClone(approval.alwaysAllow);
  task.outside = source.outside;
  task.botApi = source.botApi;
  task.whatsapp = source.whatsapp;
  if (source.botApiAsOwner) task.botApiAsOwner = true;
  task.origin = { threadId: source.threadId, messageId };
  task.lastReadMessageId = messageId;
  carryCommandCodeAccounts(source.threadId, task.threadId);
  registerImportedFork(task, history, messageId, register);
  return task;
}
