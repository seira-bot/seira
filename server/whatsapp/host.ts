import { join } from "node:path";

import { createWhatsAppTools, type ToolAnswer, type WhatsAppCaller, type WhatsAppTools } from "./agent-tools.ts";
import { openChatStore, type ChatStore } from "./chat-store.ts";
import { createWhatsAppDelivery, type WhatsAppDelivery, type WhatsAppDeliveryDeps } from "./deliver.ts";
import type { WhatsAppDriver } from "./driver.ts";
import { startExpiryPurge } from "./expiry.ts";
import { openWhatsAppConnections, type WhatsAppConnections } from "./connection.ts";
import type { WhatsAppInstaller } from "./install.ts";
import type { ImportProgress } from "./import-progress.ts";
import { createWhatsAppInbox, type WhatsAppInbox } from "./inbox.ts";
import { recordsOf } from "./access.ts";
import { createWhatsAppSender } from "./send.ts";
import { createWhatsAppLinks, type WhatsAppLinks } from "./links.ts";
import { openNumberRemovals } from "./number-removal.ts";
import { createWhatsAppNumbers, type WhatsAppNumbers } from "./numbers.ts";
import { openWhatsAppNumberSettings, type WhatsAppNumberSettings } from "./number-settings.ts";
import { type NumbersConfigStore, openNumbersConfig } from "./numbers-config.ts";
import { createOwnPhones } from "./own-phones.ts";
import { attachChatStore } from "./store-events.ts";
import { WHATSAPP_ACTIVITY_LIMIT, type WhatsAppActivityLine } from "../../shared/whatsapp-activity.ts";
import { WHATSAPP_UNSEND_WINDOW_MS } from "../../shared/whatsapp-chats.ts";
import type { WhatsAppConnectionDetails } from "../../shared/whatsapp-number-settings.ts";
import { createWhatsAppSupervisor, type WhatsAppSupervisorOptions } from "./supervisor.ts";
import { keepWhatsAppUpdated } from "./update.ts";

/**
 * Runs the native WhatsApp of this server: the program, the chat store, the purge of expired messages, and the delivery
 * of new messages to bots. All of them start and stop together.
 *
 * Nothing starts, and no `wa/` folder is made, without the preview variable, on a server that more than one person uses,
 * or before the person installed the program. Security: everyone who can see a bot can read its conversations, so on a
 * shared server the chats of one person would be open to the others.
 */
export interface WhatsAppHostDeps extends Omit<WhatsAppDeliveryDeps, "mayStart"> {
  dataDir: string;
  /** The preview variable. */
  enabled(): boolean;
  /** Only one person uses this server. Asked at each start and before each delivery. */
  available(): boolean;
  /** No bot may start a turn now. */
  turnHeld(): boolean;
  botName(bot: string): string | undefined;
  installer: Pick<WhatsAppInstaller, "state" | "verifiedExecutable" | "install" | "newerThanStarted" | "removeOldBuilds">;
  /** Tests replace these. */
  supervise?: (options: WhatsAppSupervisorOptions) => WhatsAppDriver;
  openStore?: typeof openChatStore;
  sleep?: (ms: number) => Promise<void>;
}

export type UnsendResult = "unsent" | "no_message" | "too_late" | "failed" | "not_running";

export interface WhatsAppHost {
  /** Starts everything, if this server may and the program is installed. Does nothing when it runs. */
  start(): void;
  /** Stops everything. It resolves when the program has ended and every file in `wa/` is closed. */
  stop(): Promise<void>;
  /** Stops for good, because the server ends: a later start does nothing. */
  close(): Promise<void>;
  running(): boolean;
  /** Let bots answer now: ends the quiet period of a chat. */
  endQuiet(numberId: string, chat: string): "ended" | "no_chat" | "not_running";
  /** A bot calls one of its WhatsApp tools. */
  tool(name: string, caller: WhatsAppCaller, args: Record<string, unknown>): Promise<ToolAnswer>;
  /** The bot handles chats of a number, so its own conversations have the WhatsApp tools. */
  handles(bot: string): boolean;
  /** Deletes a message that a bot sent, for everyone. */
  unsend(numberId: string, chat: string, message: string): Promise<UnsendResult>;
  /** What bots did with a number, the newest first. */
  activity(numberId: string): WhatsAppActivityLine[] | "no_number" | "not_running";
  /** The linked numbers. Undefined while WhatsApp does not run. */
  numbers(): WhatsAppNumbers | undefined;
  /** Changes who handles a number, and its other settings. Undefined while WhatsApp does not run. */
  settings(): WhatsAppNumberSettings | undefined;
  /** What is known about the connection of a number. */
  connection(numberId: string): WhatsAppConnectionDetails | "no_number" | "not_running";
  /** Links new numbers. Undefined while WhatsApp does not run. A stop ends every open link. */
  links(): WhatsAppLinks | undefined;
  /** The imports of older messages. Undefined while WhatsApp does not run. */
  imports(): Pick<ImportProgress, "list" | "close"> | undefined;
  /** The chats of the numbers, for the person. Undefined while WhatsApp does not run. */
  inbox(): WhatsAppInbox | undefined;
}

/** The program starts as soon as an install put it there, and again when an uninstall that stopped it failed. */
export function startAfterInstall<T extends Pick<WhatsAppInstaller, "install" | "installFromFile" | "uninstall">>(installer: T, start: () => void): T {
  return {
    ...installer,
    install: () => installer.install().finally(start),
    installFromFile: (source: AsyncIterable<Uint8Array>) => installer.installFromFile(source).finally(start),
    uninstall: () => installer.uninstall().finally(start),
  };
}

type Running = { driver: WhatsAppDriver; chats: ChatStore; delivery: WhatsAppDelivery; tools: WhatsAppTools; links: WhatsAppLinks; config: NumbersConfigStore; numbers: WhatsAppNumbers; settings: WhatsAppNumberSettings; connections: WhatsAppConnections; inbox: WhatsAppInbox; request: WhatsAppDriver["request"]; detach: (() => void)[] };

export function createWhatsAppHost(deps: WhatsAppHostDeps): WhatsAppHost {
  const log = deps.log ?? ((line: string) => console.warn(`whatsapp: ${line}`));
  const dir = join(deps.dataDir, "wa");
  let current: Running | undefined;
  let closing: Promise<void> | undefined;
  let wanted = false;
  let closed = false;

  const available = (): boolean => deps.enabled() && deps.available();

  function open(): Running {
    const numbers = openNumbersConfig(dir);
    // A file that does not parse stops the start here, before anything runs without the Keep private list.
    numbers.read();
    const chats = (deps.openStore ?? openChatStore)({ dir, keepPrivate: numbers.keepPrivate, ...(deps.now ? { now: deps.now } : {}) });
    const detach: (() => void)[] = [];
    try {
      const driver = (deps.supervise ?? createWhatsAppSupervisor)({ executable: () => deps.installer.verifiedExecutable(), dataDir: dir, onProblem: log });
      // First of all: it deletes the numbers whose removal or link did not end before the last stop.
      const removals = openNumberRemovals({ dir, store: chats, numbers, driver, log });
      detach.push(() => removals.close());
      const phones = createOwnPhones({ delivery: chats.delivery, driver, numbers, removals, log });
      detach.push(() => phones.stop());
      // Without `known`, a message could leave from another phone, and what the person wrote there is not stored yet.
      const request: WhatsAppDriver["request"] = async (command) => (phones.known(command.number) ? driver.request(command) : { ok: false, error: "not_connected", uncertain: false });
      const delivery = createWhatsAppDelivery(
        { chats, number: numbers.number, ownAddresses: chats.delivery.ownAddresses },
        { ...deps, log, mayStart: () => available() && !deps.turnHeld() },
      );
      let open = true;
      const tools = createWhatsAppTools({
        chats,
        delivery,
        sender: createWhatsAppSender({ driver: { request }, chats, ...(deps.sleep ? { sleep: deps.sleep } : {}) }),
        numbers: () => numbers.read().numbers,
        ownAddresses: chats.delivery.ownAddresses,
        available: () => open && available(),
        departments: deps.departments,
        runningTurns: deps.runningTurns,
        canConfine: deps.canConfine,
        botName: deps.botName,
        ...(deps.now ? { now: deps.now } : {}),
      });
      detach.push(() => void (open = false));
      detach.push(() => delivery.stop());
      detach.push(driver.onEvent((event) => {
        if (event.type !== "account") return;
        links.checked(event.number, phones.check(event.number, event.addresses));
        delivery.run();
      }));
      detach.push(attachChatStore(driver, chats, {
        accepts: phones.known,
        onStored: () => delivery.run(),
        onHistoryProgress: (numberId, _progress, last, requested) => {
          if (last && !requested) chats.delivery.historyDone(numberId);
        },
        onImported: (numberId, last) => chats.imports.batch(numberId, last),
      }));
      detach.push(startExpiryPurge(chats));
      detach.push(keepWhatsAppUpdated({ driver, installer: deps.installer, onProblem: log }));
      const links = createWhatsAppLinks({
        driver, numbers, removals, delivery: chats.delivery, imports: chats.imports, phones,
        runningTurns: deps.runningTurns, departments: deps.departments, log,
      });
      detach.push(() => links.stop());
      const inbox = createWhatsAppInbox({
        chats, departments: deps.departments, now: deps.now ?? Date.now,
        number: (id) => (removals.pending().includes(id) ? undefined : numbers.number(id)),
      });
      // Before a number is registered, so nothing new comes while it deletes what is left of the chats in Keep private.
      const settings = openWhatsAppNumberSettings({ numbers, removals, chats, inbox, runningTurns: deps.runningTurns, departments: deps.departments, log });
      detach.push(() => settings.stop());
      const connections = openWhatsAppConnections({ chats, driver, log });
      detach.push(() => connections.stop());
      const leaving = new Set(removals.pending());
      for (const { id } of numbers.read().numbers) {
        if (leaving.has(id)) continue;
        chats.delivery.numberSeen(id);
        driver.register(id);
      }
      driver.start();
      delivery.run();
      return { driver, chats, delivery, tools, links, config: numbers, numbers: createWhatsAppNumbers({ numbers, chats, driver, removals, phones, runningTurns: deps.runningTurns, departments: deps.departments, log }), settings, connections, inbox, request, detach };
    } catch (error) {
      for (const run of detach) run();
      chats.close();
      throw error;
    }
  }

  function start(): void {
    if (closed) return;
    wanted = true;
    if (current || closing || !deps.enabled() || !deps.available() || deps.installer.state().phase !== "installed") return;
    try {
      current = open();
    } catch {
      log("could not start");
    }
  }

  function stop(): Promise<void> {
    wanted = false;
    const old = current;
    if (!old) return closing ?? Promise.resolve();
    current = undefined;
    for (const run of old.detach) run();
    closing = old.driver.stop().finally(() => {
      old.chats.close();
      closing = undefined;
      // A start that came while the old program ended.
      if (wanted) start();
    });
    return closing;
  }

  return {
    start,
    stop,
    close() {
      closed = true;
      return stop();
    },
    running: () => current !== undefined,
    numbers: () => current?.numbers,
    settings: () => current?.settings,
    connection(numberId) {
      if (!current) return "not_running";
      if (!current.numbers.list().some(({ id }) => id === numberId)) return "no_number";
      return current.connections.details(numberId);
    },
    links: () => current?.links,
    imports: () => current?.chats.imports,
    inbox: () => (available() ? current?.inbox : undefined),
    endQuiet(numberId, chat) {
      if (!current) return "not_running";
      return current.chats.delivery.endQuiet(numberId, chat) ? "ended" : "no_chat";
    },
    activity(numberId) {
      if (!current) return "not_running";
      if (!current.numbers.list().some(({ id }) => id === numberId)) return "no_number";
      return current.chats.outbox.activity(numberId, WHATSAPP_ACTIVITY_LIMIT).map(({ at, event, detail }) => {
        const [bot = "", to = ""] = detail.split(" ");
        return event === "handoff" ? { at, event, bot, to } : { at, event, bot };
      });
    },
    async tool(name, caller, args) {
      if (!current) return { ok: false, error: "WhatsApp isn't running now." };
      try {
        return await current.tools.call(name, caller, args);
      } catch {
        // The error can come from the chat store, so it does not go to the log or to the bot.
        log("a tool failed");
        return { ok: false, error: "WhatsApp had a problem. Tell the person to look at the chat, and don't send again." };
      }
    },
    handles(bot) {
      if (!current || !available()) return false;
      try {
        return current.config.read().numbers.some((number) => recordsOf(number, bot, deps.departments()).length > 0);
      } catch {
        return false;
      }
    },
    async unsend(numberId, address, message) {
      const running = current;
      if (!running || !available()) return "not_running";
      const chat = running.chats.chatOf(numberId, address);
      const sent = running.chats.outbox.sent(numberId, chat, message);
      if (!sent) return "no_message";
      if ((deps.now ?? Date.now)() - sent.at >= WHATSAPP_UNSEND_WINDOW_MS) return "too_late";
      const result = await running.request({ type: "revoke", number: numberId, chat, message });
      if (!result.ok) return "failed";
      if (current !== running) return "not_running";
      running.chats.store(numberId, { chat, id: message, sender: running.chats.delivery.ownAddresses(numberId)?.[0] ?? "self@s.whatsapp.net", from_me: true, at: sent.at, kind: "text", change: "delete" }, "live");
      running.chats.outbox.note(numberId, "unsent", sent.bot);
      return "unsent";
    },
  };
}
