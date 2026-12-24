import { expect, it, vi } from "vitest";

import type { WhatsAppRequestResult } from "./driver.ts";
import { createOlderMessages } from "./older.ts";

function setup() {
  const sent: string[] = [];
  let last = 0;
  const older = createOlderMessages({
    request: async (command, onSent): Promise<WhatsAppRequestResult> => {
      const id = `r${sent.push(command.type === "history_request" ? command.chat : "")}`;
      onSent?.(id);
      return { ok: true };
    },
    inbox: { chatOf: (_number, id) => (id === "none" ? undefined : `${id}@lid`) },
    rows: { oldest: () => ({ seq: 5, id: "A1", at: 5, fromMe: false }), lastFromHistory: () => last },
  });
  return { older, sent, store: () => { last += 1; } };
}

it("ends only the request that the answer names, in the number that has it", async () => {
  const { older, store } = setup();
  const ended: string[] = [];
  const a = older.ask("n1", "a")!.then((result) => ended.push(`a ${result}`));
  const b = older.ask("n1", "b")!.then((result) => ended.push(`b ${result}`));
  older.answered("n2", "r1", true);
  older.answered("n1", "r9", true);
  await new Promise((done) => setTimeout(done));
  expect(ended).toEqual([]);
  store();
  older.answered("n1", "r2", true);
  await b;
  expect(ended).toEqual(["b loaded"]);
  older.answered("n1", "r1", false);
  await a;
  expect(ended).toEqual(["b loaded", "a no_answer"]);
});

it("is none when nothing was stored, and a message in the same second as the oldest one counts", async () => {
  const { older, store, sent } = setup();
  const first = older.ask("n1", "a")!;
  older.answered("n1", "r1", true);
  expect(await first).toBe("none");
  const second = older.ask("n1", "a")!;
  store();
  older.answered("n1", "r2", true);
  expect(await second).toBe("loaded");
  expect(sent).toEqual(["a@lid", "a@lid"]);
  expect(older.ask("n1", "none")).toBeUndefined();
});

it("gives up after 30 seconds", async () => {
  vi.useFakeTimers();
  try {
    const { older } = setup();
    const asked = older.ask("n1", "a")!;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await asked).toBe("no_answer");
  } finally {
    vi.useRealTimers();
  }
});
