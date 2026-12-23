// What subagent groups use: who and what it is counted for, and the limits that are asked before each task.
import { PublicError } from "../public-error.ts";
import type { Store } from "../store.ts";
import type { TaskSpending } from "../subagent-groups/spending.ts";
import { LOCAL_APPROVER } from "../subagent-groups/store.ts";
import type { UsageRow, UsageTrigger } from "../usage-ledger.ts";

export interface GroupSpendingDeps {
  store: Pick<Store, "bot" | "addTaskUsage">;
  /** Throws the refusal of the workspace's monthly spend limit. */
  assertWithinBudget(): void;
  /** Why a reached usage cap keeps this bot's work from starting while a person waits for it, or null. */
  capRefusal(botId: string, threadId: string): string | null;
  /** Everyone known by an address or a device, under the key that an approval of theirs is stored with. */
  people(): ReadonlyArray<{ key: string; email?: string; label?: string; lastSeenAt?: number }>;
  /** The one key that all devices of a personal Cloud's owner share. */
  ownerKey: string | null;
  driverKind(instanceId: string): string | undefined;
  book(row: Omit<UsageRow, "at" | "costSource">, tokensReported: boolean): void;
  log?(line: string): void;
}

export function createGroupSpending({ log = (line) => console.error("subagent groups:", line), ...deps }: GroupSpendingDeps): TaskSpending {
  function refusal(botId: string, threadId: string): string | null {
    try {
      deps.assertWithinBudget();
      return deps.capRefusal(botId, threadId);
    } catch (error) {
      if (error instanceof PublicError) return `Not started: ${error.message}.`;
      log(`the spending limits could not be read: ${String(error)}`);
      return "Not started: the spending limits could not be checked.";
    }
  }

  function payer(approvedBy: string): UsageTrigger {
    if (approvedBy === LOCAL_APPROVER) return { kind: "owner" };
    // Devices of one person share a key: the one with an address names them best, then the one in use.
    const [known] = deps.people().filter(({ key }) => key === approvedBy)
      .sort((one, other) => Number(Boolean(other.email)) - Number(Boolean(one.email)) || (other.lastSeenAt ?? 0) - (one.lastSeenAt ?? 0));
    if (!known && approvedBy === deps.ownerKey) return { kind: "owner" };
    return { kind: "user", ...(known?.email ? { email: known.email } : {}), ...(known?.label ? { label: known.label } : {}) };
  }

  return {
    start({ chat: { botId, threadId }, approvedBy, task: { selection: { instanceId, model } } }) {
      const text = refusal(botId, threadId);
      if (text !== null) return { ok: false, text };
      // Read before the turn: the bot, the provider and the person may be gone when it ends.
      const botName = deps.store.bot(botId)?.name ?? "", driverKind = deps.driverKind(instanceId) ?? "unknown", trigger = payer(approvedBy);
      return {
        ok: true,
        count({ turnId, startedAt, endedAt, status, reason, tokens, costUsd }) {
          const { input, output, cachedInput } = tokens ?? { input: 0, output: 0 };
          const used = { input, output, ...(cachedInput !== undefined ? { cachedInput } : {}), costUsd };
          try {
            deps.book({
              botId, botName, threadId, instanceId, driverKind, model, ...used, trigger, turnId,
              startedAt: new Date(startedAt).toISOString(), endedAt: new Date(endedAt).toISOString(),
              outcome: { status, ...(reason ? { reason } : {}) }, usageStatus: !tokens ? "unavailable" : cachedInput === undefined ? "partial" : "complete",
            }, tokens !== null);
            deps.store.addTaskUsage(botId, threadId, { ...used, besides: true });
          } catch (error) {
            log(`the usage of a task in ${threadId} was not counted: ${String(error)}`);
          }
        },
      };
    },
  };
}
