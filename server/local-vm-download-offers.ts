import { CHAT_NOTICE } from "./chat-notices.ts";
import type { ContainerComputerStatus } from "./container-computer.ts";
import { newId } from "./contracts.ts";
import { optionCardsForTools } from "./message-db.ts";
import { buildNotification, type Notification } from "./notify.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";
import type { BotRecord, Store } from "./store.ts";
import { turnWaitedOnPerson } from "./waiting-on-person.ts";

/** The runtime runs and only the desktop image is missing: Seira can build it, once the person allows the download. */
export function localVmNeedsImage(status: ContainerComputerStatus): boolean {
  return Boolean(status.runtime) && status.daemonUp && !status.image && status.container === "missing" && status.create_supported;
}

/** The card's tool name: no engine has a tool by this name, and "Always allow" is never offered for it. */
export const LOCAL_VM_DOWNLOAD_TOOL = "download_private_desktop";
export const LOCAL_VM_DOWNLOAD_DETAIL_CODE = "chat.notice.privateDesktopDownload";
/** Each select_computer call waits this long for the person's answer on the card. */
export const LOCAL_VM_DOWNLOAD_WAIT_MS = 40_000;

export type LocalVmDownloadConsent = "allowed" | "declined" | "waiting" | "ended";

type Answer = "allow" | "deny" | "ended";

interface Ask {
  requestId: string;
  threadId: string;
  generation: string;
  targetKey: string;
  requestMessageId: string | null;
  messageId: string;
  botId?: string;
  answer?: Answer;
  waiters: Set<() => void>;
}

export interface LocalVmDownloadDeps {
  store: Pick<Store, "appendMessage" | "patchMessage" | "messagesFor" | "groupByThread" | "projectBotForTask" | "setTaskActivity">;
  notify?: (notification: Notification | null) => void;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
}

/**
 * Consent to download a Private desktop's image is the person's own answer on a card in this conversation, settled
 * through the card answer route, which checks who may answer. A chat message never counts. An Allow covers one
 * desktop target and the request it was asked in, and is used once; a Deny, a stopped request or a newer message from
 * the person ends it.
 */
export function createLocalVmDownloadAsks(deps: LocalVmDownloadDeps) {
  const { store } = deps;
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const asks = new Map<string, Ask>();
  const allowed = new Map<string, { targetKey: string; requestMessageId: string | null }>();
  const declined = new Map<string, string>();

  function settle(ask: Ask, answer: Answer): void {
    asks.delete(ask.requestId);
    ask.answer = answer;
    const card = store.messagesFor(ask.threadId).find((message) => message.id === ask.messageId)?.card;
    if (card && !card.answered) {
      store.patchMessage(ask.threadId, ask.messageId, { card: { ...card, answered: answer === "allow" ? "allow" : "deny", ...(answer === "ended" ? { dismissed: true } : {}) } });
    }
    const task = ask.botId ? store.projectBotForTask(ask.botId, ask.threadId) : null;
    if (turnWaitedOnPerson(task)) store.setTaskActivity(task.id, ask.threadId, "working");
    for (const wake of ask.waiters) wake();
    ask.waiters.clear();
  }

  function post(owner: { threadId: string; generation: string }, targetKey: string, requestMessageId: string | null,
    bot: Pick<BotRecord, "id" | "name" | "color" | "avatarUrl" | "notifications"> | undefined): Ask {
    const room = store.groupByThread(owner.threadId);
    const requestId = newId();
    const detail = CHAT_NOTICE[LOCAL_VM_DOWNLOAD_DETAIL_CODE];
    const message = store.appendMessage(owner.threadId, {
      role: "bot",
      kind: "options",
      ...(room && bot ? { from: { botId: bot.id, name: bot.name, color: bot.color } } : {}),
      card: {
        title: serverLine(conversationLanguage(owner.threadId), "server.privateDesktop.downloadCard"),
        subtitle: detail,
        summaryCode: LOCAL_VM_DOWNLOAD_DETAIL_CODE,
        options: ["Allow once", "Deny"],
        requestId,
        requestType: "permission",
        tool: LOCAL_VM_DOWNLOAD_TOOL,
      },
    });
    const ask: Ask = { requestId, ...owner, targetKey, requestMessageId, messageId: message.id, botId: bot?.id, waiters: new Set() };
    asks.set(requestId, ask);
    if (bot) {
      const task = store.projectBotForTask(bot.id, owner.threadId);
      if (task?.busy) store.setTaskActivity(bot.id, owner.threadId, "waiting-on-you");
      deps.notify?.(buildNotification("approval", bot, owner.threadId, detail, {
        avatarUrl: bot.avatarUrl, requestId, ...(room && !room.dm ? { group: { id: room.id, name: room.name } } : {}),
      }));
    }
    return ask;
  }

  function waitFor(ask: Ask, waitMs: number): Promise<void> {
    if (ask.answer) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimer(timer); ask.waiters.delete(done); resolve(); };
      const timer = setTimer(done, waitMs);
      ask.waiters.add(done);
    });
  }

  return {
    /** Asks once per turn and desktop, then waits up to `waitMs` for the answer. */
    async consent(owner: { threadId: string; generation: string }, targetKey: string, requestMessageId: string | null,
      bot: Pick<BotRecord, "id" | "name" | "color" | "avatarUrl" | "notifications"> | undefined, waitMs = LOCAL_VM_DOWNLOAD_WAIT_MS): Promise<LocalVmDownloadConsent> {
      const grant = allowed.get(owner.threadId);
      if (grant?.targetKey === targetKey && grant.requestMessageId === requestMessageId) return "allowed";
      if (declined.get(owner.threadId) === owner.generation) return "declined";
      const ask = [...asks.values()].find((open) => open.threadId === owner.threadId && open.generation === owner.generation && open.targetKey === targetKey)
        ?? post(owner, targetKey, requestMessageId, bot);
      await waitFor(ask, waitMs);
      if (ask.answer === "allow") return "allowed";
      if (ask.answer === "deny") return "declined";
      return ask.answer === "ended" ? "ended" : "waiting";
    },

    /** True when the answer settled one of these cards; only the card answer route calls it. */
    answer(requestId: string, behavior: string | undefined): boolean {
      const ask = asks.get(requestId);
      if (!ask) return false;
      if (behavior === "allow") {
        allowed.set(ask.threadId, { targetKey: ask.targetKey, requestMessageId: ask.requestMessageId });
        declined.delete(ask.threadId);
      } else {
        allowed.delete(ask.threadId);
        declined.set(ask.threadId, ask.generation);
      }
      settle(ask, behavior === "allow" ? "allow" : "deny");
      return true;
    },

    /** Uses the Allow for this desktop once, only while the person has written nothing since. */
    take(threadId: string, targetKey: string, requestMessageId: string | null): boolean {
      const grant = allowed.get(threadId);
      allowed.delete(threadId);
      return grant?.targetKey === targetKey && grant.requestMessageId === requestMessageId;
    },

    /** Closes what a request left open: one turn's asks, or with no generation every ask and Allow of the thread. */
    cancel(threadId: string, generation?: string): void {
      for (const ask of asks.values()) {
        if (ask.threadId === threadId && (generation === undefined || ask.generation === generation)) settle(ask, "ended");
      }
      if (generation === undefined) {
        allowed.delete(threadId);
        declined.delete(threadId);
      }
    },

    /** Asks live in memory only: a card a previous run left open can never be answered, so it is closed at startup. */
    dismissStale(): number {
      let dismissed = 0;
      for (const { threadId, messageId } of optionCardsForTools([LOCAL_VM_DOWNLOAD_TOOL])) {
        const card = store.messagesFor(threadId).find((message) => message.id === messageId)?.card;
        if (!card?.requestId || card.answered || card.dismissed || asks.has(card.requestId)) continue;
        if (store.patchMessage(threadId, messageId, { card: { ...card, answered: "deny", dismissed: true } })) dismissed += 1;
      }
      return dismissed;
    },
  };
}
