import type { WhatsAppNumberRecord, WhatsAppRule } from "../../shared/whatsapp-numbers.ts";
import { chatId } from "./agent-tools.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver } from "./driver.ts";
import type { NumberRemovals } from "./number-removal.ts";
import type { NumbersConfigStore, WaNumber } from "./numbers-config.ts";
import type { OwnPhones } from "./own-phones.ts";
import { answeringBots, type WaAnswering } from "./router.ts";
import { ruleIds } from "./rules.ts";

/** The linked numbers, as the number page shows them. `number-settings.ts` changes them. */
export interface WhatsAppNumbers {
  list(): WhatsAppNumberRecord[];
  /** True for a number of the list, without the work that the list takes. */
  has(numberId: string): boolean;
  /**
   * Removes a number for good, with its chats and files, and signs its device out (`NumberRemovals.remove`).
   * `failed`: nothing was removed.
   */
  remove(numberId: string): "removed" | "no_number" | "failed";
}

export interface WhatsAppNumbersDeps {
  numbers: Pick<NumbersConfigStore, "read">;
  chats: Pick<ChatStore, "chatsOf">;
  driver: Pick<WhatsAppDriver, "status">;
  removals: Pick<NumberRemovals, "pending" | "remove">;
  phones: Pick<OwnPhones, "phone">;
  runningTurns(): WaAnswering["runningTurns"];
  departments(): WaAnswering["departments"];
  log: (line: string) => void;
}

export function createWhatsAppNumbers({ numbers, chats, driver, removals, phones, runningTurns, departments, log }: WhatsAppNumbersDeps): WhatsAppNumbers {
  /** The records without the numbers whose removal still runs. */
  const kept = (): WaNumber[] => {
    const leaving = removals.pending();
    return numbers.read().numbers.filter(({ id }) => !leaving.includes(id));
  };

  type ChatIds = (addresses: readonly string[]) => string[];

  /**
   * The ids of every chat that the addresses reach: a phone number that moved to another person reaches the chats of both.
   * Each address is looked up once, because rules and holders often name the same chats.
   */
  function chatIdsOf(id: string): ChatIds {
    const known = new Map<string, string[]>();
    const idsOf = (address: string): string[] => {
      const found = known.get(address) ?? chats.chatsOf(id, address).map((chat) => chatId(id, chat));
      known.set(address, found);
      return found;
    };
    return (addresses) => [...new Set(addresses.flatMap(idsOf))];
  }

  const has = (numberId: string): boolean => kept().some(({ id }) => id === numberId);

  function rulesOf(number: WaNumber, chatIds: ChatIds): WhatsAppRule[] {
    if (number.rules.length === 0) return [];
    const ids = ruleIds(number), now = { number, runningTurns: runningTurns(), departments: departments() };
    const answers = new Set(number.holders.filter((holder) => answeringBots(holder, now).length > 0).map(({ id }) => id));
    return number.rules.map(({ holder, from, mentions }, index) => ({
      id: ids[index]!, holder, ...(from === undefined ? { mentions: mentions ?? [] } : { chats: chatIds(from) }), ...(answers.has(holder) ? {} : { skipped: true as const }),
    }));
  }

  function toRecord(number: WaNumber): WhatsAppNumberRecord {
    const { id, name, holders, groups, privateChats, dailyLimit } = number;
    const phone = phones.phone(id), chatIds = chatIdsOf(id);
    const chosenOf = (chosen: readonly string[]) => {
      const ids = chatIds(chosen);
      return { chosenCount: ids.length, chosen: ids };
    };
    return {
      id,
      ...(name === undefined ? {} : { name }),
      ...(phone === undefined ? {} : { phone }),
      // The driver does not know a number only while it is signed out because another phone took it.
      status: driver.status(id) ?? { state: "signed_out" },
      holders: holders.map(({ id: holder, kind, role, scope, chats: chosen = [], pick, members }) => ({
        id: holder, kind, role, scope, ...(scope === "chosen" ? chosenOf(chosen) : {}), ...(pick === undefined ? {} : { pick }), ...(members === undefined ? {} : { members }),
      })),
      rules: rulesOf(number, chatIds),
      groups,
      privateCount: privateChats.length,
      dailyLimit,
    };
  }

  return {
    list: () => kept().map(toRecord),
    has,
    remove(numberId) {
      if (!has(numberId)) return "no_number";
      try {
        removals.remove(numberId);
      } catch {
        log("a number could not be removed");
        return "failed";
      }
      return "removed";
    },
  };
}
