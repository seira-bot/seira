import { whatsappPhoneOf } from "../../shared/whatsapp-numbers.ts";
import type { DeliveryState } from "./delivery-state.ts";
import type { WhatsAppDriver } from "./driver.ts";
import type { NumberRemovals } from "./number-removal.ts";
import type { NumbersConfigStore } from "./numbers-config.ts";

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

/**
 * What the addresses of a number say about it:
 * - `own`: it is the phone that this number always had, or its first one.
 * - `duplicate`: `of` is another number here that has the same phone.
 * - `other_phone`: this number belongs to another phone.
 */
export type OwnPhoneCheck = { result: "own" } | { result: "duplicate"; of: string } | { result: "other_phone" };

export interface OwnPhones {
  /** Call it first for each `account` event. After `other_phone` the number is on its way out of WhatsApp. */
  check(numberId: string, addresses: readonly string[]): OwnPhoneCheck;
  /** The phone number as `+` and digits, when WhatsApp told it. */
  phone(numberId: string): string | undefined;
  stop(): void;
}

export interface OwnPhonesDeps {
  delivery: Pick<DeliveryState, "ownAddresses" | "setOwnAddresses">;
  driver: Pick<WhatsAppDriver, "register" | "unregister" | "request">;
  numbers: Pick<NumbersConfigStore, "read" | "number">;
  removals: Pick<NumberRemovals, "pending">;
  log: (line: string) => void;
}

/** An address without the part that names one device. */
const personOf = (address: string): string => address.replace(/:\d+(?=@)/, "");

function overlap(one: readonly string[], other: readonly string[]): boolean {
  const people = new Set(one.map(personOf));
  return other.some((address) => people.has(personOf(address)));
}

/**
 * Knows which phone each number belongs to.
 *
 * Security: a number keeps its bots, its private chats and its old chats when it is linked again, so another phone must
 * not take its place. Its events are dropped at once, and its device is signed out, also after a restart in between.
 */
export function createOwnPhones({ delivery, driver, numbers, removals, log }: OwnPhonesDeps): OwnPhones {
  const waits = new Map<NodeJS.Timeout, () => void>();
  const leaving = new Set<string>();
  let stopped = false;

  const pause = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(() => {
      waits.delete(timer);
      resolve();
    }, ms);
    timer.unref?.();
    waits.set(timer, resolve);
  });

  async function signOut(numberId: string): Promise<void> {
    for (let retryMs = FIRST_RETRY_MS; !stopped; retryMs = Math.min(MAX_RETRY_MS, retryMs * 2)) {
      const result = await driver.request({ type: "logout", number: numberId });
      if (result.ok || result.error === "not_linked") break;
      await pause(retryMs);
    }
    leaving.delete(numberId);
    if (stopped || removals.pending().includes(numberId) || numbers.number(numberId) === undefined) return;
    // It can be linked again, with its own phone.
    driver.register(numberId);
  }

  return {
    check(numberId, addresses) {
      const known = delivery.ownAddresses(numberId);
      if (known !== undefined && known.length > 0 && addresses.length > 0 && !overlap(known, addresses)) {
        if (!leaving.has(numberId)) {
          leaving.add(numberId);
          driver.unregister(numberId);
          log("a number was linked with another phone, so it is signed out");
          void signOut(numberId).catch(() => log("a number with another phone could not be signed out"));
        }
        return { result: "other_phone" };
      }
      if (addresses.length > 0) delivery.setOwnAddresses(numberId, addresses);
      const gone = removals.pending();
      const twin = numbers.read().numbers.find(({ id }) => id !== numberId && !gone.includes(id) && overlap(delivery.ownAddresses(id) ?? [], addresses));
      return twin ? { result: "duplicate", of: twin.id } : { result: "own" };
    },
    phone: (numberId) => whatsappPhoneOf(delivery.ownAddresses(numberId) ?? []),
    stop() {
      stopped = true;
      for (const [timer, done] of waits) {
        clearTimeout(timer);
        done();
      }
      waits.clear();
    },
  };
}
