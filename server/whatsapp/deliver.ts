import type { Message, Store } from "../store.ts";
import { whatsappPrompt, WA_CONTEXT_MESSAGES } from "./bot-prompt.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WaNumber } from "./numbers-config.ts";
import { routeWhatsAppMessage, type WaRoute } from "./router.ts";

/**
 * Gives each new WhatsApp chat message to the one bot that the router picks.
 *
 * Rules that this file keeps:
 * - Security: the words of a chat come from an outside person, so the turn runs in a conversation that is marked
 *   `whatsapp`. There the bot works confined and at Ask, with only the WhatsApp tools for this one chat and no saved
 *   allowance (`bot-api-fence.ts`), and a bot whose AI cannot be confined gets no chat.
 * - A message is due in the chat store until its turn started or was refused. A bot that is busy gets the messages of
 *   the chat together when it is free, so nothing waits in a second queue.
 * - The conversation keeps one fixed line for each turn, not what the person wrote. A message that is deleted, that
 *   disappears or that goes to Keep private therefore leaves no copy there.
 * - When no bot can answer, the chat waits for the person. A turn that ends without an answer in the chat leaves it
 *   waiting too, because nobody else would know.
 * - The log gets fixed labels only.
 */

/** Starts the id of a line, before the number of the last message that its turn gets. */
const LINE_ID = "wa:";

/** Wait before the next look at a chat whose bot is busy, or whose turn could not start now. */
export const WA_DELIVERY_RETRY_MS = 5_000;

/** Tries of a turn that fails for an unknown reason. */
const MAX_TRIES = 5;

/** The turn cannot start until a person changes something, so waiting does not help. */
const REFUSED = new Set(["spend_cap", "guest_engine", "managed_policy", "bot_held", "bot_paused"]);

/** The turn can start later. These do not count as a try. */
const LATER = new Set(["thread_busy", "thread_limit", "settling", "restarting", "updating"]);

export interface WhatsAppTurnOptions {
  threadId: string;
  automationSource: "api";
  unattended: true;
  userMessage: Message;
  onSettled: (outcome: { ok: boolean }) => void;
  onDispatchError: (message: string) => void;
}

export interface WhatsAppDeliveryDeps {
  store: Pick<Store, "taskByThread" | "createTask" | "patchTask" | "appendMessage" | "messagesFor">;
  /** False while a turn may not start for any bot, or on a server that more than one person uses. */
  mayStart(): boolean;
  startTurn(botId: string, text: string, options: WhatsAppTurnOptions): Promise<unknown>;
  threadBusy(botId: string, threadId: string): boolean;
  canStart(botId: string, threadId: string): boolean;
  /** The AI of this bot can run a turn with no shell and no tools. */
  canConfine(botId: string): boolean;
  /** Every bot that exists, with the number of turns that it runs now. */
  runningTurns(): ReadonlyMap<string, number>;
  /** The bots of each department, by the id that `wa/numbers.json` uses. */
  departments(): ReadonlyMap<string, ReadonlySet<string>>;
  /** Tells the person in the conversation that a restart cut the turn. */
  cutByRestart?(threadId: string): void;
  /** A conversation that was just made: whose it is on a Cloud. */
  opened?(threadId: string): void;
  words(): { title: string; newMessage: string };
  now?: () => number;
  retryMs?: number;
  log?: (line: string) => void;
}

export interface WhatsAppDelivery {
  /** Looks at every chat that has a due message. */
  run(): void;
  /** What the bot of a chat did with it: it answered, or its answer did not go out. */
  answered(numberId: string, chat: string, ok: boolean): void;
  /** The turn that runs in this chat already answered, and no later message was left to the person. */
  answeredNow(numberId: string, chat: string): boolean;
  stop(): void;
}

type Setup = {
  chats: ChatStore;
  number(id: string): WaNumber | undefined;
  /** The addresses of the number itself, or undefined before the engine reported them. */
  ownAddresses(numberId: string): readonly string[] | undefined;
};

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? "");

export function createWhatsAppDelivery({ chats, number: numberOf, ownAddresses }: Setup, deps: WhatsAppDeliveryDeps): WhatsAppDelivery {
  const { delivery } = chats;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(`whatsapp delivery: ${line}`));
  const tries = new Map<string, number>();
  /** Lines that are in a conversation although their message still waits: its turn did not start, or the chat went to another bot meanwhile. */
  const written = new Map<string, Message>();
  /** The turns that run, by their conversation. `ok`: the bot answered in the chat. `left`: a later message was left to the person. */
  const turns = new Map<string, { ok: boolean; left: boolean }>();
  let stopped = false;
  let running = false;
  let asked = false;
  let timer: NodeJS.Timeout | undefined;

  function later(): void {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      run();
    }, deps.retryMs ?? WA_DELIVERY_RETRY_MS);
    timer.unref?.();
  }

  /** The running turn of a chat, by any address of the chat. */
  function turnIn(numberId: string, chat: string): { ok: boolean; left: boolean } | undefined {
    const bot = delivery.chat(numberId, chat).owner?.bot;
    const thread = bot === undefined ? undefined : delivery.thread(numberId, chat, bot);
    return thread === undefined ? undefined : turns.get(thread);
  }

  function threadFor(numberId: string, chat: string, bot: string): string | undefined {
    const known = delivery.thread(numberId, chat, bot);
    if (known !== undefined && deps.store.taskByThread(bot, known)?.whatsapp === true) return known;
    // Security: the mark comes before anything is shown or started, so no turn runs here without the fence.
    const task = deps.store.createTask(bot, deps.words().title, false, undefined, undefined, "ask", undefined, undefined, (created) => deps.opened?.(created.threadId));
    if (!task) return undefined;
    deps.store.patchTask(bot, task.threadId, { whatsapp: true, outside: true });
    delivery.setThread(numberId, chat, bot, task.threadId);
    return task.threadId;
  }

  async function deliver(numberId: string, chat: string): Promise<void> {
    const due = delivery.due(numberId, chat);
    const last = due.at(-1);
    if (last === undefined) return;
    const key = `${numberId} ${chat}`;
    const finish = (waiting: boolean, place: string | undefined = chat): void => {
      delivery.settle(due);
      if (waiting && place !== undefined) {
        delivery.setWaiting(numberId, place, true);
        const turn = turnIn(numberId, place);
        if (turn) turn.left = true;
      }
      tries.delete(key);
    };
    const record = numberOf(numberId);
    const stored = chats.chat(numberId, chat);
    if (record === undefined || stored === undefined) return finish(false);
    const own = ownAddresses(numberId);
    // Without its own addresses the number cannot see that a group mentions it. The engine reports them when it connects.
    if (stored.kind === "group" && record.groups === "mentioned" && own === undefined) return;

    const state = delivery.chat(numberId, chat);
    const routed = due.map(({ seq, message }): { seq: number; route: WaRoute } => ({
      seq,
      route: routeWhatsAppMessage({
        number: record,
        ownAddresses: own ?? [],
        chat: { kind: stored.kind, ...state },
        message,
        source: "live",
        now: now(),
        runningTurns: deps.runningTurns(),
        departments: deps.departments(),
        lastPicked: delivery.lastPicked(numberId),
      }),
    }));
    const chosen = routed.findLast(({ route }) => route.turn);
    if (chosen === undefined || !chosen.route.turn) return finish(routed.some(({ route }) => !route.turn && route.waiting));
    const { bot, holder, by } = chosen.route;
    if (!deps.canConfine(bot)) {
      log("the AI of a bot cannot take a chat");
      return finish(true);
    }
    const threadId = threadFor(numberId, chat, bot);
    if (threadId === undefined) return finish(true);
    if (deps.threadBusy(bot, threadId) || !deps.canStart(bot, threadId)) return later();

    const ids = new Set(due.map(({ seq }) => `${LINE_ID}${seq}`));
    let line = written.get(threadId);
    // Another bot got the message of this line, so the line stands for nothing that waits.
    if (line?.sendId === undefined || !ids.has(line.sendId)) line = undefined;
    if (line === undefined) {
      const rows = deps.store.messagesFor(threadId);
      const before = rows.findLastIndex((row) => row.sendId !== undefined && ids.has(row.sendId));
      if (before >= 0) {
        // The server stopped after the line was written. If the bot did not answer, the person has to look. What came
        // after that line was in no turn yet, and neither was a message of a chat that joined this one.
        // The message that the line names always goes, so this comes to an end also without a mark.
        delivery.settle(due.filter(({ seq, shown }) => shown || `${LINE_ID}${seq}` === rows[before]!.sendId));
        const answeredBefore = rows.slice(before + 1).some((row) => row.role === "bot" && row.kind === "text");
        if (!answeredBefore) deps.cutByRestart?.(threadId);
        // A turn that ran leaves the mark as it is: only an answer in the chat ends it.
        if (!answeredBefore) delivery.setWaiting(numberId, chat, true);
        return run();
      }
      delivery.markShown(due);
      line = deps.store.appendMessage(threadId, { role: "user", kind: "text", text: deps.words().newMessage, via: "api", sendId: `${LINE_ID}${last.seq}` });
      written.set(threadId, line);
    }
    const group = stored.kind !== "direct";
    const prompt = whatsappPrompt(delivery.context(numberId, chat, group ? chosen.seq : last.seq, WA_CONTEXT_MESSAGES), group);
    const turn = { ok: false, left: false };
    /** The chat of this conversation. Its address can change while the turn runs, and `chat` can name another person then. */
    const here = (): string | undefined => delivery.chatOfThread(bot, threadId)?.chat;
    /** Somebody gave the chat to another bot while the turn started. The messages are for that one, so they stay due. */
    const givenAway = (place: string | undefined): boolean => place !== undefined && delivery.chat(numberId, place).owner?.bot !== bot;
    const ended = (ok: boolean): void => {
      if (stopped) return;
      turns.delete(threadId);
      const mine = here();
      // A bot that gave the chat to another one has no more to say about it.
      if (mine !== undefined && delivery.chat(numberId, mine).owner?.bot === bot) {
        delivery.setOwner(numberId, mine, bot, now());
        // The chat went away and came back while the turn ran, so what it answered is still due.
        if (turn.ok) delivery.settle(due);
        if (ok && turn.ok && !turn.left) delivery.setWaiting(numberId, mine, false);
      }
      run();
    };
    // The bot has the chat before its turn starts: its tools work only in a chat that is its own.
    delivery.setOwner(numberId, chat, bot, now());
    turns.set(threadId, turn);
    // Until the turn ends well the chat counts as waiting, so a turn that a stop cuts is not forgotten.
    delivery.setWaiting(numberId, chat, true);
    try {
      await deps.startTurn(bot, prompt, {
        threadId,
        automationSource: "api",
        unattended: true,
        userMessage: line,
        onSettled: ({ ok }) => ended(ok),
        onDispatchError: () => ended(false),
      });
    } catch (error) {
      if (stopped) return;
      const code = codeOf(error);
      turns.delete(threadId);
      const mine = here();
      if (givenAway(mine)) return run();
      if (mine !== undefined) {
        delivery.setWaiting(numberId, mine, state.waiting);
        delivery.setOwner(numberId, mine, state.owner?.bot, state.owner?.activeAt ?? 0);
      }
      if (LATER.has(code)) return later();
      const failed = (tries.get(key) ?? 0) + 1;
      if (!REFUSED.has(code) && failed < MAX_TRIES) {
        tries.set(key, failed);
        return later();
      }
      log(REFUSED.has(code) ? "a bot may not take a chat now" : "a turn could not start");
      written.delete(threadId);
      return finish(true, mine);
    }
    if (stopped) return;
    // The line stays known: the chat can come back to this bot before another one gets the message.
    if (givenAway(here())) return run();
    written.delete(threadId);
    finish(false);
    if (by !== "owner") delivery.setLastPicked(numberId, holder, bot);
  }

  async function runAll(): Promise<void> {
    running = true;
    try {
      while (asked && !stopped) {
        asked = false;
        const waiting = delivery.dueChats();
        if (waiting.length > 0 && !deps.mayStart()) {
          later();
          break;
        }
        for (const { numberId, chat } of waiting) {
          if (stopped) break;
          try {
            await deliver(numberId, chat);
          } catch {
            // The message stays due. One chat must not stop the others.
            if (!stopped) log("a chat could not be given to a bot");
            later();
          }
        }
      }
    } catch {
      if (!stopped) log("the chats could not be read");
      later();
    } finally {
      running = false;
    }
  }

  function run(): void {
    if (stopped) return;
    asked = true;
    if (!running) void runAll();
  }

  return {
    run,
    answered(numberId, chat, ok) {
      const turn = turnIn(numberId, chat);
      if (turn) turn.ok = ok;
      // A person asked for it in the conversation, or in another one: no turn of this module ends here.
      else delivery.setWaiting(numberId, chat, !ok);
    },
    answeredNow(numberId, chat) {
      const turn = turnIn(numberId, chat);
      return turn !== undefined && turn.ok && !turn.left;
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
