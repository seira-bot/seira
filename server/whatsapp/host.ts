import { join } from "node:path";

import { openChatStore, type ChatStore } from "./chat-store.ts";
import { createWhatsAppDelivery, type WhatsAppDelivery, type WhatsAppDeliveryDeps } from "./deliver.ts";
import type { WhatsAppDriver } from "./driver.ts";
import { startExpiryPurge } from "./expiry.ts";
import type { WhatsAppInstaller } from "./install.ts";
import type { ImportProgress } from "./import-progress.ts";
import { createWhatsAppLinks, type WhatsAppLinks } from "./links.ts";
import { openNumberRemovals } from "./number-removal.ts";
import { createWhatsAppNumbers, type WhatsAppNumbers } from "./numbers.ts";
import { openNumbersConfig } from "./numbers-config.ts";
import { createOwnPhones } from "./own-phones.ts";
import { attachChatStore } from "./store-events.ts";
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
  installer: Pick<WhatsAppInstaller, "state" | "verifiedExecutable" | "install" | "newerThanStarted" | "removeOldBuilds">;
  /** Tests replace these. */
  supervise?: (options: WhatsAppSupervisorOptions) => WhatsAppDriver;
  openStore?: typeof openChatStore;
}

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
  /** The linked numbers. Undefined while WhatsApp does not run. */
  numbers(): WhatsAppNumbers | undefined;
  /** Links new numbers. Undefined while WhatsApp does not run. A stop ends every open link. */
  links(): WhatsAppLinks | undefined;
  /** The imports of older messages. Undefined while WhatsApp does not run. */
  imports(): Pick<ImportProgress, "list" | "close"> | undefined;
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

type Running = { driver: WhatsAppDriver; chats: ChatStore; delivery: WhatsAppDelivery; links: WhatsAppLinks; numbers: WhatsAppNumbers; detach: (() => void)[] };

export function createWhatsAppHost(deps: WhatsAppHostDeps): WhatsAppHost {
  const log = deps.log ?? ((line: string) => console.warn(`whatsapp: ${line}`));
  const dir = join(deps.dataDir, "wa");
  let current: Running | undefined;
  let closing: Promise<void> | undefined;
  let wanted = false;
  let closed = false;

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
      const delivery = createWhatsAppDelivery(
        { chats, number: numbers.number, ownAddresses: chats.delivery.ownAddresses },
        { ...deps, log, mayStart: () => deps.enabled() && deps.available() && !deps.turnHeld() },
      );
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
      const leaving = new Set(removals.pending());
      for (const { id } of numbers.read().numbers) {
        if (leaving.has(id)) continue;
        chats.delivery.numberSeen(id);
        driver.register(id);
      }
      driver.start();
      delivery.run();
      return { driver, chats, delivery, links, numbers: createWhatsAppNumbers({ numbers, driver, removals, phones, log }), detach };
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
    links: () => current?.links,
    imports: () => current?.chats.imports,
    endQuiet(numberId, chat) {
      if (!current) return "not_running";
      return current.chats.delivery.endQuiet(numberId, chat) ? "ended" : "no_chat";
    },
  };
}
