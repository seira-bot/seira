import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, HISTORY_BATCH_MESSAGES, openChatStore } from "./chat-store.ts";
import { importHistory } from "./history-import.ts";

const person = "1555010001@s.whatsapp.net";
const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function open(): ChatStore {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-history-"));
  folders.push(dir);
  const store = openChatStore({ dir: join(dir, "wa") });
  stores.push(store);
  return store;
}

const make = (count: number, from = 0): WaMessage[] =>
  Array.from({ length: count }, (_, i) => ({ chat: person, id: `H${from + i}`, sender: person, from_me: false, at: 1_700_000_000_000 + from + i, kind: "text" as const, text: `old ${from + i}` }));

describe("importing history (AC-32, AC-44)", () => {
  it("stores every message of a large import and tags it as history", async () => {
    const store = open();
    const total = HISTORY_BATCH_MESSAGES * 3 + 7;
    expect(await importHistory(store, "n1", make(total))).toBe("stored");
    const rows = store.messages("n1", person);
    expect(rows).toHaveLength(total);
    expect(rows.every((row) => row.source === "history")).toBe(true);
  });

  it("writes at most 500 messages in one transaction", async () => {
    const store = open();
    const written: number[] = [];
    const total = () => store.messages("n1", person).length;
    await importHistory(store, "n1", make(1_200), { yieldToLoop: async () => void written.push(total()) });
    expect([...written, total()]).toEqual([500, 1_000, 1_200]);
  });

  it("yields to the event loop once between two batches", async () => {
    const store = open();
    let yields = 0;
    await importHistory(store, "n1", make(HISTORY_BATCH_MESSAGES * 3), {
      yieldToLoop: async () => {
        yields += 1;
      },
    });
    expect(yields).toBe(2);
  });

  it("lets other callbacks run after each batch", async () => {
    const store = open();
    const seen: number[] = [];
    // This callback is queued before the first yield, so it runs after the first batch and before the second.
    setImmediate(() => seen.push(store.messages("n1", person).length));
    await importHistory(store, "n1", make(HISTORY_BATCH_MESSAGES * 4));
    expect(seen).toEqual([HISTORY_BATCH_MESSAGES]);
  });

  it("reports a repeated import as duplicate and an empty one as stored", async () => {
    const store = open();
    const batch = make(10);
    await importHistory(store, "n1", batch);
    expect(await importHistory(store, "n1", batch)).toBe("duplicate");
    expect(await importHistory(store, "n1", [])).toBe("stored");
  });

  it("throws on a failure and keeps the batches before it", async () => {
    const store = open();
    const messages = make(HISTORY_BATCH_MESSAGES * 2);
    Object.defineProperty(messages[HISTORY_BATCH_MESSAGES + 3], "text", {
      get() {
        throw new Error("fixture failure");
      },
    });
    await expect(importHistory(store, "n1", messages)).rejects.toThrow("fixture failure");
    expect(store.messages("n1", person)).toHaveLength(HISTORY_BATCH_MESSAGES);
    // The engine sends the event again: the stored batch is a duplicate and the rest is stored.
    const retry = make(HISTORY_BATCH_MESSAGES * 2);
    expect(await importHistory(store, "n1", retry)).toBe("stored");
    expect(store.messages("n1", person)).toHaveLength(HISTORY_BATCH_MESSAGES * 2);
  });
});
