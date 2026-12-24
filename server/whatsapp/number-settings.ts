import { WHATSAPP_MAX_RULES, type WhatsAppHolderChange, type WhatsAppNumberChange, type WhatsAppRuleChange, whatsappRuleNames } from "../../shared/whatsapp-number-settings.ts";
import { type Departments, isPrivate } from "./access.ts";
import { chatId } from "./agent-tools.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppInbox } from "./inbox.ts";
import { deleteMediaFiles } from "./media-files.ts";
import type { NumberRemovals } from "./number-removal.ts";
import type { NumbersConfigStore, WaHolder, WaNumber, WaRule } from "./numbers-config.ts";
import { answeringBots } from "./router.ts";
import { isSameRule, ruleIds } from "./rules.ts";

/**
 * Changes who handles a number, who answers first, when bots answer in its groups, how many chats a bot may start, and which chats are in
 * Keep private.
 *
 * Rules that this file keeps:
 * - Each change reads the records and writes them back without a wait, so two changes at once both stay.
 * - A change of a holder that somebody removed adds nothing back.
 * - A rule names a holder that can answer chats of the number. The router checks it again for each message.
 * - A rule is found by what it says. One that somebody changed or removed is not there any more, so no change hits another rule.
 * - A chat goes to Keep private in the records first. From then on nothing of it is stored and no bot opens it. Then its
 *   messages and files are deleted. What fails is tried again, also after a restart.
 */

/** How often a deletion that failed is tried again. */
const RETRY_MS = 60_000;

export type HolderResult = "saved" | "no_number" | "no_holder" | "taken" | "gone" | "no_chat";
export type RuleResult = "saved" | "no_number" | "no_holder" | "taken" | "gone" | "no_chat" | "full";
export type KeepPrivateResult = "saved" | "no_number" | "no_chat" | "failed";

export interface WhatsAppNumberSettings {
  change(numberId: string, change: WhatsAppNumberChange): "saved" | "no_number";
  /**
   * `no_holder`: the bot or the department is not there any more. `taken`: it handles the number already.
   * `gone`: it does not handle the number any more. `no_chat`: one of the chosen chats is not there.
   */
  holder(numberId: string, change: WhatsAppHolderChange): HolderResult;
  /**
   * `no_holder`: the bot or the department cannot answer chats of this number now. `taken`: the same rule is there already.
   * `gone`: the rule, or the one to put it before, is not there any more. `full`: the number has the most rules.
   */
  rule(numberId: string, change: WhatsAppRuleChange): RuleResult;
  /** `failed`: nothing changed. */
  keepPrivate(numberId: string, chat: string, on: boolean): KeepPrivateResult;
  stop(): void;
}

export interface WhatsAppNumberSettingsDeps {
  numbers: Pick<NumbersConfigStore, "read" | "write">;
  removals: Pick<NumberRemovals, "pending">;
  chats: Pick<ChatStore, "makePrivate" | "endPrivate" | "clearRemovedText" | "hasRemovedText" | "usesMedia" | "mediaDir" | "chatOf" | "chatsOf" | "inbox">;
  inbox: Pick<WhatsAppInbox, "chatOf" | "chatsOf">;
  /** The bots that are on this server. */
  runningTurns(): ReadonlyMap<string, number>;
  departments(): Departments;
  log: (line: string) => void;
}

/** Opening it deletes what an earlier run left of the chats in Keep private. Open it before a number is registered. */
export function openWhatsAppNumberSettings({ numbers, removals, chats, inbox, runningTurns, departments, log }: WhatsAppNumberSettingsDeps): WhatsAppNumberSettings {
  /** Chats whose messages are not deleted yet, and files that a program still had open. */
  const unfinished = new Map<string, { numberId: string; chat: string }>();
  const files = new Set<string>();

  const numberOf = (numberId: string): WaNumber | undefined =>
    removals.pending().includes(numberId) ? undefined : numbers.read().numbers.find(({ id }) => id === numberId);

  function save(changed: WaNumber): void {
    numbers.write({ numbers: numbers.read().numbers.map((number) => (number.id === changed.id ? changed : number)) });
  }

  function attempt(step: () => void, failure: string): void {
    try {
      step();
    } catch {
      log(failure);
    }
  }

  function finish(): void {
    for (const [key, { numberId, chat }] of unfinished) {
      attempt(() => {
        for (const sha256 of chats.makePrivate(numberId, chat).droppedMedia) files.add(sha256);
        unfinished.delete(key);
      }, "a chat in Keep private could not be deleted yet");
    }
    for (const sha256 of files) {
      attempt(() => {
        // A message that came after the deletion can have the same file.
        if (!chats.usesMedia(sha256)) deleteMediaFiles(chats.mediaDir, [sha256]);
        files.delete(sha256);
      }, "a media file could not be deleted yet");
    }
    if (chats.hasRemovedText()) attempt(() => chats.clearRemovedText(), "removed text could not be cleared yet");
  }

  function erase(numberId: string, chat: string): void {
    unfinished.set(`${numberId}\0${chat}`, { numberId, chat });
  }

  /** The chat is not private any more. A deletion that failed earlier must not take its new messages. */
  function settled(numberId: string, chat: string, others: readonly string[]): void {
    const late = [...unfinished].filter(([, one]) => one.numberId === numberId && chats.chatsOf(numberId, one.chat).includes(chat));
    for (const [key] of late) unfinished.delete(key);
    // The same address can stand for the chat of another person, which stays private.
    if (late.length > 0) for (const other of others) erase(numberId, other);
  }

  for (const { id, privateChats } of numbers.read().numbers) {
    if (!removals.pending().includes(id)) for (const chat of privateChats) erase(id, chat);
  }
  finish();
  const timer = setInterval(finish, RETRY_MS);
  timer.unref?.();

  /**
   * The addresses for the chats that the person ticked, or undefined when one of them is not there. Together they reach
   * no other chat: a phone number that moved to another person belongs to the chats of both.
   */
  function chosen(number: WaNumber, ids: readonly string[], before: readonly string[]): string[] | undefined {
    if (ids.length === 0) return [];
    const reachedBy = (address: string): string[] => chats.chatsOf(number.id, address);
    const listed = inbox.chatsOf(number.id, ids);
    const held = before.map((address) => ({ address, reached: reachedBy(address) }));
    // A chat without a message is not in the list, but the holder or the rule can have it already.
    const known = new Map([...held.flatMap(({ reached }) => reached.map((chat) => [chatId(number.id, chat), chat] as const)), ...listed]);
    // The person can have the id from before the chat got its other address.
    for (const { address, reached } of held) {
      const id = chatId(number.id, address);
      if (reached.length === 1 && !known.has(id)) known.set(id, reached[0]!);
    }
    if (!ids.every((id) => known.has(id))) return undefined;
    const ticked = new Set(ids.map((id) => known.get(id)!));
    const kept = held.filter(({ reached }) => reached.every((chat) => ticked.has(chat)));
    const addresses = new Set(kept.map(({ address }) => address)), covered = new Set(kept.flatMap(({ reached }) => reached));
    for (const chat of ticked) {
      if (covered.has(chat)) continue;
      if (reachedBy(chat).every((other) => ticked.has(other))) addresses.add(chat);
      // The person sees this chat and would think that it is saved. One that is not in the list can go.
      else if (listed.has(chatId(number.id, chat))) return undefined;
    }
    return addresses.size === 0 ? undefined : [...addresses];
  }

  function membersNow(department: string, before: readonly string[]): string[] {
    const bots = runningTurns(), now = departments().get(department) ?? new Set<string>();
    const stay = before.filter((bot) => now.has(bot) && bots.has(bot));
    return [...stay, ...[...now].filter((bot) => bots.has(bot) && !stay.includes(bot))];
  }

  return {
    change(numberId, change) {
      const number = numberOf(numberId);
      if (!number) return "no_number";
      save({ ...number, ...change });
      return "saved";
    },
    holder(numberId, change) {
      const number = numberOf(numberId);
      if (!number) return "no_number";
      const existing = number.holders.find(({ id, kind }) => id === change.id && kind === change.kind);
      if (change.action === "remove") {
        if (!existing) return "gone";
        // A rule can only name a holder of the number.
        save({ ...number, holders: number.holders.filter((holder) => holder !== existing), rules: number.rules.filter(({ holder }) => holder !== existing.id) });
        return "saved";
      }
      if (change.action === "add" && number.holders.some(({ id }) => id === change.id)) return "taken";
      if (change.action === "change" && !existing) return "gone";
      const { id, role, scope } = change;
      const picked = scope === "chosen" ? chosen(number, change.chats ?? [], existing?.chats ?? []) : [];
      if (!picked) return "no_chat";
      const base = { id, role, scope, ...(scope === "chosen" ? { chats: picked } : {}) };
      let holder: WaHolder;
      if (change.kind === "bot") {
        if (!runningTurns().has(id)) return "no_holder";
        holder = { ...base, kind: "bot" };
      } else {
        const members = membersNow(id, existing?.members ?? []);
        if (members.length === 0) return "no_holder";
        holder = { ...base, kind: "department", pick: change.pick, members };
      }
      save({ ...number, holders: existing ? number.holders.map((one) => (one === existing ? holder : one)) : [...number.holders, holder] });
      return "saved";
    },
    rule(numberId, change) {
      const number = numberOf(numberId);
      if (!number) return "no_number";
      const { rules } = number, ids = ruleIds(number);
      const at = change.action === "add" ? rules.length : ids.indexOf(change.rule);
      if (at < 0) return "gone";
      if (change.action === "remove") {
        save({ ...number, rules: rules.toSpliced(at, 1) });
        return "saved";
      }
      if (change.action === "move") {
        const target = change.before === null ? rules.length : ids.indexOf(change.before);
        if (target < 0) return "gone";
        save({ ...number, rules: rules.toSpliced(at, 1).toSpliced(target > at ? target - 1 : target, 0, rules[at]!) });
        return "saved";
      }
      if (change.action === "add" && rules.length >= WHATSAPP_MAX_RULES) return "full";
      const holder = number.holders.find(({ id }) => id === change.holder);
      if (!holder || answeringBots(holder, { number, runningTurns: runningTurns(), departments: departments() }).length === 0) return "no_holder";
      let rule: WaRule;
      if ("chats" in change) {
        const from = chosen(number, change.chats, rules[at]?.from ?? []);
        if (!from) return "no_chat";
        rule = { holder: holder.id, from };
      } else {
        rule = { holder: holder.id, mentions: whatsappRuleNames(change.mentions) };
      }
      if (rules.some((other, index) => index !== at && isSameRule(other, rule))) return "taken";
      save({ ...number, rules: rules.toSpliced(at, 1, rule) });
      return "saved";
    },
    keepPrivate(numberId, id, on) {
      const number = numberOf(numberId);
      if (!number) return "no_number";
      const chat = inbox.chatOf(numberId, id);
      if (chat === undefined) return "no_chat";
      const addresses = chats.inbox.addressesOf(numberId, chat);
      try {
        if (on) {
          if (!isPrivate(number, addresses)) save({ ...number, privateChats: [...number.privateChats, chat] });
          erase(numberId, chat);
          finish();
          return "saved";
        }
        if (!isPrivate(number, addresses)) return "saved";
        // What a deletion that failed left behind must not come back into view.
        for (const sha256 of chats.makePrivate(numberId, chat).droppedMedia) files.add(sha256);
        // An address can have belonged to two people. The chat of the other one stays private.
        const removed = number.privateChats.filter((address) => addresses.includes(address));
        const others = removed.flatMap((address) => chats.chatsOf(numberId, address)).filter((other) => other !== chat);
        const privateChats = [...new Set([...number.privateChats.filter((address) => !removed.includes(address)), ...others])];
        if (isPrivate({ ...number, privateChats }, addresses)) return "failed";
        // Before the records, so no message from the private time gets in between.
        chats.endPrivate(numberId, removed);
        save({ ...number, privateChats });
        settled(numberId, chat, others);
        finish();
        return "saved";
      } catch {
        log("Keep private could not be changed");
        return "failed";
      }
    },
    stop: () => clearInterval(timer),
  };
}
