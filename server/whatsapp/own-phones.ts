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
  /** Call it first for each `account` event. After `other_phone` or `duplicate`, a number that has a record is on its way out
   * of WhatsApp. The link of a new number removes it. */
  check(numberId: string, addresses: readonly string[]): OwnPhoneCheck;
  /** The number is linked again now, so nobody knows whose phone it has until the next `check`. */
  expect(numberId: string): void;
  /** WhatsApp told whose phone it is, and it is the right one. Take nothing of a number before that. */
  known(numberId: string): boolean;
  /** Resolves when the other phone is signed out, for a number that is on its way out because of that. */
  left(numberId: string): Promise<void> | undefined;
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
 * No event of a number is taken before its phone was checked (`known`).
 */
export function createOwnPhones({ delivery, driver, numbers, removals, log }: OwnPhonesDeps): OwnPhones {
  const waits = new Map<NodeJS.Timeout, () => void>();
  const leaving = new Map<string, Promise<void>>();
  const right = new Set<string>();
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
    driver.register(numberId, "signed_out");
  }

  function leave(numberId: string): void {
    if (leaving.has(numberId)) return;
    driver.unregister(numberId);
    log("a number was linked with another phone, so it is signed out");
    leaving.set(numberId, signOut(numberId).catch(() => log("a number with another phone could not be signed out")));
  }

  return {
    check(numberId, addresses) {
      const known = delivery.ownAddresses(numberId);
      right.delete(numberId);
      if (known !== undefined && known.length > 0) {
        if (addresses.length > 0 && !overlap(known, addresses)) {
          leave(numberId);
          return { result: "other_phone" };
        }
      } else {
        const gone = removals.pending();
        const twin = numbers.read().numbers.find(({ id }) => id !== numberId && !gone.includes(id) && overlap(delivery.ownAddresses(id) ?? [], addresses));
        if (twin) {
          // Its address is not kept, so the number still has no phone.
          if (numbers.number(numberId) !== undefined) leave(numberId);
          return { result: "duplicate", of: twin.id };
        }
      }
      if (addresses.length > 0) {
        delivery.setOwnAddresses(numberId, addresses);
        right.add(numberId);
      }
      return { result: "own" };
    },
    expect: (numberId) => void right.delete(numberId),
    known: (numberId) => right.has(numberId),
    left: (numberId) => leaving.get(numberId),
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
