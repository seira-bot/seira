import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, openChatStore } from "./chat-store.ts";
import { purgeExpiredMessages, startExpiryPurge } from "./expiry.ts";
import { deleteMediaFiles } from "./media-files.ts";

const person = "1555010001@s.whatsapp.net";
const hash = (n: number) => n.toString(16).padStart(64, "0");
const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function open(now: () => number): ChatStore {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-expiry-"));
  folders.push(dir);
  const store = openChatStore({ dir: join(dir, "wa"), now });
  stores.push(store);
  return store;
}

const message = (id: string, extra: Partial<WaMessage> = {}): WaMessage => ({ chat: person, id, sender: person, from_me: false, at: 1_700_000_000_000, kind: "text", text: `text ${id}`, ...extra });

describe("deleteMediaFiles", () => {
  it("deletes files named by a SHA-256 and ignores any other name", () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-wa-media-"));
    folders.push(dir);
    writeFileSync(join(dir, hash(1)), "x");
    writeFileSync(join(dir, "keep.txt"), "x");
    deleteMediaFiles(dir, [hash(1), hash(2), "keep.txt", "../outside", ""]);
    expect(existsSync(join(dir, hash(1)))).toBe(false);
    expect(existsSync(join(dir, "keep.txt"))).toBe(true);
  });
});

describe("purgeExpiredMessages (AC-35)", () => {
  it("removes all expired messages in several batches, yielding between them, and deletes unused media", async () => {
    let time = 1_000;
    const store = open(() => time);
    for (let i = 0; i < 1_200; i++) store.store("n1", message(`M${i}`, { expires_at: 2_000 + i }), "live");
    store.store("n1", message("IMG", { kind: "image", media: { mime: "image/jpeg", size: 1, sha256: hash(5), ref: "r" }, expires_at: 2_500 }), "live");
    store.store("n1", message("KEEP"), "live");
    writeFileSync(join(store.mediaDir, hash(5)), "bytes");
    time = 10_000;
    let yields = 0;
    const removed = await purgeExpiredMessages(store, {
      yieldToLoop: async () => {
        yields += 1;
      },
    });
    expect(removed).toBe(1_201);
    expect(yields).toBe(2);
    expect(existsSync(join(store.mediaDir, hash(5)))).toBe(false);
    expect(store.messages("n1", person).map((m) => m.id)).toEqual(["KEEP"]);
  });
});

describe("startExpiryPurge (AC-35)", () => {
  it("runs at once, then on each tick, and stops when told", async () => {
    vi.useFakeTimers();
    let time = 1_000;
    const store = open(() => time);
    store.store("n1", message("A", { expires_at: 5_000 }), "live");
    store.store("n1", message("B", { expires_at: 20_000 }), "live");
    const removeMedia = vi.fn();
    const stop = startExpiryPurge(store, { intervalMs: 1_000, removeMedia, yieldToLoop: async () => {} });
    time = 6_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.messages("n1", person).map((m) => m.id)).toEqual(["B"]);
    stop();
    time = 30_000;
    await vi.advanceTimersByTimeAsync(5_000);
    // `messages()` hides B by its time, so count the rows that the purge left in the file.
    expect(store.purgeExpired().removed).toBe(1);
  });

  it("logs one fixed line when a run fails and keeps running", async () => {
    vi.useFakeTimers();
    const store = open(() => 1_000);
    vi.spyOn(store, "purgeExpired").mockImplementation(() => {
      throw new Error("secret detail");
    });
    const lines: string[] = [];
    const stop = startExpiryPurge(store, { intervalMs: 1_000, log: (line) => lines.push(line) });
    await vi.advanceTimersByTimeAsync(2_500);
    stop();
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.join("\n")).not.toContain("secret");
  });
});
