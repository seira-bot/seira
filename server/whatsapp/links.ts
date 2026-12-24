import { randomBytes } from "node:crypto";

import type { WhatsAppLinkEnd, WhatsAppLinkMethod, WhatsAppLinkRequest, WhatsAppLinkStarted, WhatsAppLinkView } from "../../shared/whatsapp-link.ts";
import type { WhatsAppNumberSetup } from "../../shared/whatsapp-link-setup.ts";
import { WHATSAPP_DEFAULT_DAILY_LIMIT } from "../../shared/whatsapp-numbers.ts";
import type { WhatsAppDeliveryDeps } from "./deliver.ts";
import type { DeliveryState } from "./delivery-state.ts";
import type { WhatsAppDriver, WhatsAppRequest } from "./driver.ts";
import type { ImportProgress } from "./import-progress.ts";
import type { NumberRemovals } from "./number-removal.ts";
import type { NumbersConfigStore, WaHolder } from "./numbers-config.ts";

/** Links that may wait for a phone at the same time, of all people together. */
export const WA_MAX_OPEN_LINKS = 4;

/** How long a new link waits for the program to answer, for example right after its install. */
const READY_WAIT_MS = 15_000;
const READY_RETRY_MS = 250;

/** The program starts to count the life of a code before the code is here, so it can end a link this much earlier. */
const EXPIRY_SLACK_MS = 2_000;

/**
 * Links new numbers.
 *
 * Security invariants:
 * - A QR code and a pairing code give access to the WhatsApp account of the person. They are only in the memory of this
 *   module, only while they can be used, and only `read` with the same person and the same link id gives them out. No
 *   error and no log line holds one, or a phone number.
 * - Each link gets a new random number id. An id is never used again.
 * - The number id is on disk before the link starts (`NumberRemovals.reserve`). Every link that does not end well removes
 *   its number, which also signs out a phone that linked it in the last moment.
 */
export interface WhatsAppLinks {
  /** Starts a link for `person`. An older link of the same person ends. `onLinked` runs when the number is linked. */
  start(person: string, request: WhatsAppLinkRequest, onLinked?: () => void): WhatsAppLinkStarted | "busy" | "failed";
  /** The link now, or undefined when there is none with this id that `person` started. */
  read(person: string, id: string): WhatsAppLinkView | undefined;
  /** Ends a link. Its number goes too, also when the phone linked it just now, unless somebody handles it already. */
  cancel(person: string, id: string): boolean;
  /** Saves the name and the first holder of a number that nobody handles yet. */
  setUp(numberId: string, setup: WhatsAppNumberSetup): "saved" | "no_number" | "no_holder" | "already_set";
  /** Forgets every code. The numbers that were not linked yet are removed at the next start. */
  stop(): void;
}

export interface WhatsAppLinksDeps extends Pick<WhatsAppDeliveryDeps, "runningTurns" | "departments"> {
  driver: Pick<WhatsAppDriver, "register" | "unregister" | "request" | "onEvent">;
  numbers: Pick<NumbersConfigStore, "read" | "write" | "number">;
  removals: Pick<NumberRemovals, "reserve" | "keep" | "remove">;
  delivery: Pick<DeliveryState, "numberSeen">;
  imports: Pick<ImportProgress, "begin">;
  /** The addresses of a number itself, or undefined before the program reported them. */
  ownAddresses(numberId: string): readonly string[] | undefined;
  now?: () => number;
  log: (line: string) => void;
}

interface Link {
  id: string;
  number: string;
  method: WhatsAppLinkMethod;
  state: { phase: "open"; code?: { value: string; expiresAt: number }; codeEndsAt?: number } | { phase: "linked" } | { phase: "ended"; reason: WhatsAppLinkEnd };
}

const newId = (): string => randomBytes(16).toString("base64url");

/** The phone number of an address, without the part that names one device. */
function phoneOf(addresses: readonly string[] | undefined): string | undefined {
  for (const address of addresses ?? []) {
    const digits = /^(\d{6,15})(?::\d+)?@s\.whatsapp\.net$/.exec(address)?.[1];
    if (digits) return `+${digits}`;
  }
  return undefined;
}

export function createWhatsAppLinks(deps: WhatsAppLinksDeps): WhatsAppLinks {
  const { driver, numbers, removals, log } = deps;
  const now = deps.now ?? Date.now;
  /** The last link of each person. */
  const links = new Map<string, Link>();
  const waits = new Set<() => void>();
  let stopped = false;

  const detach = driver.onEvent((event) => {
    if (event.type !== "qr" && event.type !== "pair_code") return;
    for (const { number, state } of links.values()) {
      if (number !== event.number || state.phase !== "open") continue;
      const lifetimeMs = event.expires_in * 1000;
      const code = { value: event.code, expiresAt: now() + lifetimeMs };
      state.code = code;
      state.codeEndsAt = code.expiresAt;
      setTimeout(() => {
        if (state.code === code) delete state.code;
      }, lifetimeMs).unref?.();
    }
  });

  function discard(number: string): void {
    try {
      removals.remove(number);
    } catch {
      // Its id is still on disk, so the next start removes it.
      driver.unregister(number);
      log("a number could not be removed yet");
    }
  }

  function end(link: Link, reason: WhatsAppLinkEnd): void {
    link.state = { phase: "ended", reason };
    discard(link.number);
  }

  /** Takes the link of a person away. A linked number stays only when `keepLinked` is set or somebody handles it. */
  function drop(person: string, link: Link, keepLinked: boolean): void {
    links.delete(person);
    const { phase } = link.state;
    link.state = { phase: "ended", reason: "failed" };
    if (phase === "ended") return;
    if (phase === "linked") {
      const record = numbers.number(link.number);
      if (keepLinked || record === undefined || record.holders.length > 0) return;
    }
    discard(link.number);
  }

  const pause = (): Promise<void> => new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      waits.delete(done);
      resolve();
    };
    const timer = setTimeout(done, READY_RETRY_MS);
    timer.unref?.();
    waits.add(done);
  });

  async function run(link: Link, command: WhatsAppRequest, onLinked?: () => void): Promise<void> {
    const giveUpAt = now() + READY_WAIT_MS;
    const isOpen = (): boolean => !stopped && link.state.phase === "open";
    let result = await driver.request(command);
    // The driver sent nothing after this answer, so asking again starts no second link.
    while (isOpen() && !result.ok && result.error === "unavailable" && now() < giveUpAt) {
      await pause();
      if (isOpen()) result = await driver.request(command);
    }
    if (!isOpen() || link.state.phase !== "open") return;
    if (!result.ok) return end(link, link.state.codeEndsAt !== undefined && now() >= link.state.codeEndsAt - EXPIRY_SLACK_MS ? "expired" : "failed");
    // From here no reader gets a code any more.
    link.state = { phase: "linked" };
    try {
      numbers.write({ numbers: [...numbers.read().numbers, { id: link.number, holders: [], rules: [], groups: "mentioned", privateChats: [], dailyLimit: WHATSAPP_DEFAULT_DAILY_LIMIT }] });
      removals.keep(link.number);
    } catch {
      log("a new number could not be written down");
      return end(link, "failed");
    }
    try {
      deps.imports.begin(link.number);
    } catch {
      log("the progress of an import could not be written down");
    }
    onLinked?.();
  }

  function view(link: Link): WhatsAppLinkView {
    const { state } = link;
    if (state.phase === "ended") return { phase: "ended", reason: state.reason };
    if (state.phase === "linked") {
      const phone = phoneOf(deps.ownAddresses(link.number));
      return { phase: "linked", number: link.number, ...(phone === undefined ? {} : { phone }) };
    }
    const expiresInMs = state.code ? state.code.expiresAt - now() : 0;
    if (!state.code || expiresInMs <= 0) return { phase: "waiting" };
    return { phase: "code", method: link.method, code: state.code.value, expiresInMs };
  }

  return {
    start(person, request, onLinked) {
      if (stopped) return "failed";
      const old = links.get(person);
      if (old) drop(person, old, true);
      if ([...links.values()].filter(({ state }) => state.phase === "open").length >= WA_MAX_OPEN_LINKS) return "busy";
      const link: Link = { id: newId(), number: newId(), method: request.method, state: { phase: "open" } };
      try {
        removals.reserve(link.number);
      } catch {
        log("a link could not be written down");
        return "failed";
      }
      links.set(person, link);
      try {
        // Before the link, because the phone sends its old chats as soon as it is linked.
        deps.delivery.numberSeen(link.number);
        driver.register(link.number, "linking");
      } catch {
        drop(person, link, false);
        log("a link could not start");
        return "failed";
      }
      const { number } = link;
      void run(link, request.method === "qr" ? { type: "link_qr", number } : { type: "link_code", number, phone: request.phone.replace(/^\+/, "") }, onLinked);
      return { id: link.id, ...view(link) };
    },
    read(person, id) {
      const link = links.get(person);
      return link?.id === id ? view(link) : undefined;
    },
    cancel(person, id) {
      const link = links.get(person);
      if (link?.id !== id) return false;
      drop(person, link, false);
      return true;
    },
    setUp(numberId, { name, holder }) {
      const config = numbers.read();
      const number = config.numbers.find((one) => one.id === numberId);
      if (!number) return "no_number";
      const [first, ...others] = number.holders;
      let holders: WaHolder[] = [];
      if (first) {
        // The same holder again is a repeat of a request whose answer was lost. What is stored stays: it can hold chats
        // and bots that this request does not name.
        const same = others.length === 0 && holder?.id === first.id && holder.kind === first.kind && first.role === "answers"
          && holder.scope === first.scope && (holder.kind === "bot" || holder.pick === first.pick);
        if (!same) return "already_set";
        holders = number.holders;
      } else if (holder?.kind === "bot") {
        if (!deps.runningTurns().has(holder.id)) return "no_holder";
        holders.push({ id: holder.id, kind: "bot", role: "answers", scope: holder.scope });
      } else if (holder) {
        const bots = deps.runningTurns();
        const members = [...(deps.departments().get(holder.id) ?? [])].filter((bot) => bots.has(bot));
        if (members.length === 0) return "no_holder";
        holders.push({ id: holder.id, kind: "department", role: "answers", scope: holder.scope, pick: holder.pick, members });
      }
      numbers.write({ numbers: config.numbers.map((one) => (one === number ? { ...one, ...(name === undefined ? {} : { name }), holders } : one)) });
      return "saved";
    },
    stop() {
      stopped = true;
      detach();
      links.clear();
      for (const done of waits) done();
    },
  };
}
