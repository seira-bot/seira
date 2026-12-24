import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import { chatId } from "./agent-tools.ts";
import { createWhatsAppNumbers, type WhatsAppNumbersDeps } from "./numbers.ts";
import { openNumbersConfig, type WaNumber } from "./numbers-config.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0)) run(); });

const number = (id: string, more: Partial<WaNumber> = {}): WaNumber => ({ id, holders: [], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30, ...more });

function setup(records: WaNumber[], over: Partial<WhatsAppNumbersDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), "seira-wa-numbers-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const config = openNumbersConfig(join(root, "wa"));
  config.write({ numbers: records });
  const statuses = new Map<string, WhatsAppNumberStatus>(), pending: string[] = [], logged: string[] = [];
  const remove = vi.fn((id: string) => void pending.push(id));
  const numbers = createWhatsAppNumbers({
    numbers: config, chats: { chatOf: (_id, chat) => chat }, driver: { status: (id) => statuses.get(id) }, removals: { pending: () => pending, remove },
    phones: { phone: (id) => (id === "n1" ? "+15550100505" : undefined) }, runningTurns: () => new Map([["b1", 0], ["b2", 0]]), departments: () => new Map([["Care", new Set(["b2"])]]), log: (line) => void logged.push(line), ...over,
  });
  return { numbers, config, statuses, pending, remove, logged };
}

it("lists each number with its live status, its phone and who handles it, and no chat address", () => {
  const { numbers, statuses } = setup([
    number("n1", { name: "Shop", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chats: ["1555010001@s.whatsapp.net", "1555010002@s.whatsapp.net"] }, { id: "Care", kind: "department", role: "read", scope: "all", pick: "turns", members: ["b2"] }], privateChats: ["1555010003@s.whatsapp.net"] }),
    number("n2"),
  ]);
  statuses.set("n1", { state: "connected" });
  expect(numbers.list()).toEqual([
    { id: "n1", name: "Shop", phone: "+15550100505", status: { state: "connected" }, holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chosenCount: 2, chosen: [chatId("n1", "1555010001@s.whatsapp.net"), chatId("n1", "1555010002@s.whatsapp.net")] }, { id: "Care", kind: "department", role: "read", scope: "all", pick: "turns", members: ["b2"] }], rules: [], groups: "mentioned", privateCount: 1, dailyLimit: 30 },
    { id: "n2", status: { state: "signed_out" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 },
  ]);
  expect(JSON.stringify(numbers.list())).not.toMatch(/155501000|@s\.whatsapp/);
  statuses.set("n1", { state: "reconnecting" });
  expect(numbers.list()[0]!.status).toEqual({ state: "reconnecting" });
});

it("gives the rules in their order without a chat address, and marks those that no bot can take", () => {
  const { numbers, config } = setup([
    number("n1", {
      holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "read", scope: "all" }, { id: "b9", kind: "bot", role: "answers", scope: "all" }, { id: "Care", kind: "department", role: "answers", scope: "all", pick: "free", members: ["b2"] }],
      rules: [{ holder: "b9", mentions: ["Ana"] }, { holder: "b1", from: ["1555010001@s.whatsapp.net"] }, { holder: "b2", mentions: ["Ben"] }, { holder: "Care", mentions: ["Cy"] }, { holder: "Care", mentions: ["Cy"] }],
    }),
  ]);
  const { rules } = numbers.list()[0]!;
  const id = expect.stringMatching(/^r_[0-9a-f]{20}$/);
  expect(rules).toEqual([
    { id, holder: "b9", mentions: ["Ana"], skipped: true },
    { id, holder: "b1", chats: [chatId("n1", "1555010001@s.whatsapp.net")] },
    { id, holder: "b2", mentions: ["Ben"], skipped: true },
    { id, holder: "Care", mentions: ["Cy"], skipped: true },
    { id, holder: "Care", mentions: ["Cy"], skipped: true },
  ]);
  expect(new Set(rules.map((rule) => rule.id)).size).toBe(5);
  expect(JSON.stringify(rules)).not.toMatch(/155501000/);
  const before = config.read().numbers[0]!;
  config.write({ numbers: [{ ...before, rules: before.rules.toReversed() }] });
  expect(numbers.list()[0]!.rules[3]!.id).toBe(rules[1]!.id);
});

it("removes a number once, and does not show it while its removal still runs", () => {
  const { numbers, remove } = setup([number("n1"), number("n2")]);
  expect(numbers.remove("n9")).toBe("no_number");
  expect(numbers.remove("n1")).toBe("removed");
  expect(numbers.list().map(({ id }) => id)).toEqual(["n2"]);
  expect(numbers.remove("n1")).toBe("no_number");
  expect(remove.mock.calls).toEqual([["n1"]]);
});

it("says that nothing was removed when the removal could not be written down", () => {
  const { numbers, logged } = setup([number("n1")], { removals: { pending: () => [], remove: () => { throw new Error("disk full"); } } });
  expect(numbers.remove("n1")).toBe("failed");
  expect(numbers.list()).toHaveLength(1);
  expect(logged).toEqual(["a number could not be removed"]);
});
