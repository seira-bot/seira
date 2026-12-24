import type { WhatsAppNumberRecord } from "../../shared/whatsapp-numbers.ts";
import { chatId } from "./agent-tools.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver } from "./driver.ts";
import type { NumberRemovals } from "./number-removal.ts";
import type { NumbersConfigStore, WaNumber } from "./numbers-config.ts";
import type { OwnPhones } from "./own-phones.ts";

/** The linked numbers, as the number page shows them. `number-settings.ts` changes them. */
export interface WhatsAppNumbers {
  list(): WhatsAppNumberRecord[];
  /**
   * Removes a number for good, with its chats and files, and signs its device out (`NumberRemovals.remove`).
   * `failed`: nothing was removed.
   */
  remove(numberId: string): "removed" | "no_number" | "failed";
}

export interface WhatsAppNumbersDeps {
  numbers: Pick<NumbersConfigStore, "read">;
  chats: Pick<ChatStore, "chatOf">;
  driver: Pick<WhatsAppDriver, "status">;
  removals: Pick<NumberRemovals, "pending" | "remove">;
  phones: Pick<OwnPhones, "phone">;
  log: (line: string) => void;
}

export function createWhatsAppNumbers({ numbers, chats, driver, removals, phones, log }: WhatsAppNumbersDeps): WhatsAppNumbers {
  /** The records without the numbers whose removal still runs. */
  const kept = (): WaNumber[] => {
    const leaving = removals.pending();
    return numbers.read().numbers.filter(({ id }) => !leaving.includes(id));
  };

  function toRecord({ id, name, holders, groups, privateChats, dailyLimit }: WaNumber): WhatsAppNumberRecord {
    const phone = phones.phone(id);
    return {
      id,
      ...(name === undefined ? {} : { name }),
      ...(phone === undefined ? {} : { phone }),
      // The driver does not know a number only while it is signed out because another phone took it.
      status: driver.status(id) ?? { state: "signed_out" },
      holders: holders.map(({ id: holder, kind, role, scope, chats: chosen = [], pick, members }) => ({
        id: holder, kind, role, scope, ...(scope === "chosen" ? { chosenCount: chosen.length, chosen: [...new Set(chosen.map((chat) => chatId(id, chats.chatOf(id, chat))))] } : {}), ...(pick === undefined ? {} : { pick }), ...(members === undefined ? {} : { members }),
      })),
      groups,
      privateCount: privateChats.length,
      dailyLimit,
    };
  }

  return {
    list: () => kept().map(toRecord),
    remove(numberId) {
      if (!kept().some(({ id }) => id === numberId)) return "no_number";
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
