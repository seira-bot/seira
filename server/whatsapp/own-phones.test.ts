import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openChatStore } from "./chat-store.ts";
import type { WhatsAppRequestResult } from "./driver.ts";
import { openNumbersConfig } from "./numbers-config.ts";
import { createOwnPhones } from "./own-phones.ts";

const PHONE = "15550100505@s.whatsapp.net", LID = "123456789012345@lid";
const OTHER = ["15550100506@s.whatsapp.net", "223456789012345@lid"];
const cleanup: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  vi.useRealTimers();
});

function setup(answers: WhatsAppRequestResult[] = []) {
  const root = mkdtempSync(join(tmpdir(), "seira-wa-phones-")), dir = join(root, "wa");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const chats = openChatStore({ dir }), numbers = openNumbersConfig(dir);
  cleanup.push(() => chats.close());
  numbers.write({ numbers: ["n1", "n2"].map((id) => ({ id, holders: [], rules: [], groups: "mentioned" as const, privateChats: [], dailyLimit: 30 })) });
  for (const id of ["n1", "n2"]) chats.delivery.numberSeen(id);
  const calls: string[] = [], pending: string[] = [], logged: string[] = [];
  const phones = createOwnPhones({
    delivery: chats.delivery, numbers, removals: { pending: () => pending }, log: (line) => void logged.push(line),
    driver: {
      register: (id, initial) => void calls.push(`register ${id} ${initial}`),
      unregister: (id) => void calls.push(`unregister ${id}`),
      request: async ({ type, number }) => { calls.push(`${type} ${number}`); return answers.shift() ?? { ok: true }; },
    },
  });
  cleanup.push(() => phones.stop());
  return { phones, chats, numbers, calls, pending, logged };
}
const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

it("keeps the phone of a number, also for a time when WhatsApp does not tell it", () => {
  const { phones, chats } = setup();
  expect(phones.phone("n1")).toBeUndefined();
  expect(phones.check("n1", [PHONE, LID])).toEqual({ result: "own" });
  expect(phones.phone("n1")).toBe("+15550100505");
  expect(phones.check("n1", [])).toEqual({ result: "own" });
  expect(phones.known("n1")).toBe(false);
  expect(chats.delivery.ownAddresses("n1")).toEqual([PHONE, LID]);
});

it("knows the same phone by one of its two addresses, on any of its devices", () => {
  const { phones, calls } = setup();
  phones.check("n1", [PHONE, LID]);
  expect(phones.check("n1", ["15550100505:12@s.whatsapp.net"])).toEqual({ result: "own" });
  phones.check("n1", [PHONE, LID]);
  expect(phones.check("n1", [LID])).toEqual({ result: "own" });
  expect(calls).toEqual([]);
});

it("signs a number out whose phone another number has, and does not keep the phone for it", async () => {
  const { phones, pending, calls } = setup();
  phones.check("n1", [PHONE, LID]);
  expect(phones.check("n2", ["15550100505:3@s.whatsapp.net"])).toEqual({ result: "duplicate", of: "n1" });
  expect([phones.phone("n2"), phones.known("n2")]).toEqual([undefined, false]);
  await wait();
  expect(calls).toEqual(["unregister n2", "logout n2", "register n2 signed_out"]);
  // The number that had the phone first keeps it.
  expect(phones.check("n1", [PHONE, LID])).toEqual({ result: "own" });
  pending.push("n1");
  expect(phones.check("n2", [PHONE])).toEqual({ result: "own" });
});

it("leaves a number without a record to its link", async () => {
  const { phones, calls } = setup();
  phones.check("n1", [PHONE, LID]);
  expect(phones.check("new", [PHONE])).toEqual({ result: "duplicate", of: "n1" });
  await wait();
  expect(calls).toEqual([]);
});

it("knows the phone only after a check, and not any more when the number is linked again", () => {
  const { phones } = setup();
  phones.check("n1", [PHONE, LID]);
  expect([phones.known("n1"), phones.known("n2")]).toEqual([true, false]);
  phones.expect("n1");
  expect(phones.known("n1")).toBe(false);
  phones.check("n1", OTHER);
  expect(phones.known("n1")).toBe(false);
  phones.check("n1", [LID]);
  expect(phones.known("n1")).toBe(true);
});

it("drops another phone at once, signs it out until that worked, and lets the number be linked again", async () => {
  const { phones, calls, logged } = setup([{ ok: false, error: "unavailable", uncertain: false }, { ok: false, error: "timeout", uncertain: true }]);
  phones.check("n1", [PHONE, LID]);
  expect(phones.check("n1", OTHER)).toEqual({ result: "other_phone" });
  expect(calls).toEqual(["unregister n1", "logout n1"]);
  // The first phone stays the one of this number.
  expect(phones.phone("n1")).toBe("+15550100505");
  expect(phones.check("n1", OTHER)).toEqual({ result: "other_phone" });
  const left = vi.fn();
  void phones.left("n1")!.then(left);
  await wait(1_000);
  expect(left).not.toHaveBeenCalled();
  expect(calls).toEqual(["unregister n1", "logout n1", "logout n1"]);
  await wait(2_000);
  expect(calls).toEqual(["unregister n1", "logout n1", "logout n1", "logout n1", "register n1 signed_out"]);
  expect(left).toHaveBeenCalledOnce();
  expect(phones.left("n1")).toBeUndefined();
  expect(logged.join()).not.toMatch(/\d{5}/);
});

it("does not bring a number back that was removed in between, or after a stop", async () => {
  const removed = setup();
  removed.phones.check("n1", [PHONE]);
  removed.phones.check("n1", OTHER);
  removed.pending.push("n1");
  await wait();
  expect(removed.calls).toEqual(["unregister n1", "logout n1"]);

  const stopped = setup([{ ok: false, error: "unavailable", uncertain: false }]);
  stopped.phones.check("n1", [PHONE]);
  stopped.phones.check("n1", OTHER);
  await wait();
  stopped.phones.stop();
  await wait(60_000);
  expect(stopped.calls).toEqual(["unregister n1", "logout n1"]);
});
