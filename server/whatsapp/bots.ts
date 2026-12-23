import { serverLine } from "../server-lines.ts";
import { type Store, sectionKey } from "../store.ts";
import type { WhatsAppDeliveryDeps } from "./deliver.ts";

/** The bots and departments of this server, and the words of a WhatsApp conversation in the language of the app. */
export function whatsappBots(store: () => Pick<Store, "bots" | "sections">, threadBusy: WhatsAppDeliveryDeps["threadBusy"], language: () => string | undefined): Pick<WhatsAppDeliveryDeps, "runningTurns" | "departments" | "words"> {
  return {
    // A bot that lives on another server takes no chat of this one.
    runningTurns: () => new Map(store().bots.filter((bot) => !bot.home && !bot.movedTo).map((bot) => [bot.id, (bot.tasks ?? []).filter((task) => threadBusy(bot.id, task.threadId)).length])),
    departments: () => new Map(store().sections.map((name) => [name, new Set(store().bots.filter((bot) => sectionKey(bot.section) === name).map((bot) => bot.id))])),
    words: () => ({ title: serverLine(language(), "server.whatsapp.chat"), newMessage: serverLine(language(), "server.whatsapp.newMessage") }),
  };
}
