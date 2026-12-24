import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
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
    numbers: config, driver: { status: (id) => statuses.get(id) }, removals: { pending: () => pending, remove },
    phones: { phone: (id) => (id === "n1" ? "+15550100505" : undefined) }, log: (line) => void logged.push(line), ...over,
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
    { id: "n1", name: "Shop", phone: "+15550100505", status: { state: "connected" }, holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chosenCount: 2 }, { id: "Care", kind: "department", role: "read", scope: "all", pick: "turns", members: ["b2"] }], groups: "mentioned", privateCount: 1, dailyLimit: 30 },
    { id: "n2", status: { state: "signed_out" }, holders: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 },
  ]);
  statuses.set("n1", { state: "reconnecting" });
  expect(numbers.list()[0]!.status).toEqual({ state: "reconnecting" });
});

it("renames one number and changes nothing else", () => {
  const { numbers, config } = setup([number("n1", { name: "Shop", dailyLimit: 5 }), number("n2")]);
  expect(numbers.rename("n1", "Night desk")).toBe("saved");
  expect(numbers.rename("n9", "Night desk")).toBe("no_number");
  expect(config.read().numbers).toMatchObject([{ id: "n1", name: "Night desk", dailyLimit: 5 }, { id: "n2" }]);
  expect(config.number("n2")!.name).toBeUndefined();
});

it("removes a number once, and does not show it while its removal still runs", () => {
  const { numbers, remove } = setup([number("n1"), number("n2")]);
  expect(numbers.remove("n9")).toBe("no_number");
  expect(numbers.remove("n1")).toBe("removed");
  expect(numbers.list().map(({ id }) => id)).toEqual(["n2"]);
  expect([numbers.remove("n1"), numbers.rename("n1", "Shop")]).toEqual(["no_number", "no_number"]);
  expect(remove.mock.calls).toEqual([["n1"]]);
});

it("says that nothing was removed when the removal could not be written down", () => {
  const { numbers, logged } = setup([number("n1")], { removals: { pending: () => [], remove: () => { throw new Error("disk full"); } } });
  expect(numbers.remove("n1")).toBe("failed");
  expect(numbers.list()).toHaveLength(1);
  expect(logged).toEqual(["a number could not be removed"]);
});
