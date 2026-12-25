import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import { openChatStore } from "./chat-store.ts";
import { openWhatsAppConnections, WA_LAST_SEEN_MS } from "./connection.ts";
import type { WhatsAppDriver } from "./driver.ts";

const NOW = 1_800_000_000_000;
const cleanup: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  vi.useRealTimers();
});

function setup(dir = mkdtempSync(join(tmpdir(), "seira-wa-connection-"))) {
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const chats = openChatStore({ dir });
  const listeners = new Set<(numberId: string, status: WhatsAppNumberStatus | undefined) => void>();
  const onStatus: WhatsAppDriver["onStatus"] = (listener) => { listeners.add(listener); return () => void listeners.delete(listener); };
  const logged: string[] = [];
  const connections = openWhatsAppConnections({ chats, driver: { onStatus }, log: (line) => void logged.push(line) });
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    connections.stop();
    chats.close();
  };
  cleanup.push(close);
  chats.delivery.numberSeen("n1");
  const say = (state: WhatsAppNumberStatus["state"] | undefined) => { for (const listener of listeners) listener("n1", state && { state }); };
  return { dir, chats, connections, say, close, logged };
}

it("leaves out when a number was last seen until it was connected once", () => {
  const { connections, say } = setup();
  say("linking");
  say("reconnecting");
  say("signed_out");
  expect(connections.details("n1")).toEqual({ storageBytes: expect.any(Number), downloadedBytes: 0 });
});

it("remembers the end of the last connection, also after a restart", () => {
  const { dir, connections, say, close } = setup();
  say("connected");
  expect(connections.details("n1").lastSeenAt).toBe(NOW);
  vi.advanceTimersByTime(60_000);
  say("reconnecting");
  vi.advanceTimersByTime(60_000);
  say("signed_out");
  expect(connections.details("n1").lastSeenAt).toBe(NOW + 60_000);
  close();
  const later = setup(dir);
  expect(later.connections.details("n1").lastSeenAt).toBe(NOW + 60_000);
  later.say("connected");
  vi.advanceTimersByTime(60_000);
  later.close();
  expect(setup(dir).connections.details("n1").lastSeenAt).toBe(NOW + 180_000);
});

it("writes the time down now and then, so a crash loses little of it", () => {
  const { chats, say } = setup();
  say("connected");
  vi.advanceTimersByTime(WA_LAST_SEEN_MS + 1_000);
  expect(chats.delivery.lastSeen("n1")).toBe(NOW + WA_LAST_SEEN_MS);
});

it("keeps nothing of a removed number", () => {
  const { chats, connections, say } = setup();
  say("connected");
  chats.removeNumber("n1");
  say(undefined);
  expect(connections.details("n1").lastSeenAt).toBeUndefined();
});

it("counts the chats and the cached files, and leaves out a size that it cannot read", () => {
  const { dir, chats, connections } = setup();
  const before = connections.details("n1").storageBytes!;
  expect(connections.details("n1").downloadedBytes).toBe(0);
  const sizes = ["", "-wal", "-shm"].map((end) => statSync(`${chats.file}${end}`).size);
  expect(Math.min(...sizes)).toBeGreaterThan(0);
  expect(before).toBe(sizes.reduce((sum, size) => sum + size, 0));
  writeFileSync(join(dir, "media", "a".repeat(64)), "12345");
  appendFileSync(join(dir, "numbers.json"), "not counted");
  expect(connections.details("n1")).toMatchObject({ storageBytes: before + 5, downloadedBytes: 5 });
  rmSync(join(dir, "media"), { recursive: true });
  expect(connections.details("n1")).toEqual({});
});

it("goes on when the time cannot be written down, and logs no id", () => {
  const { chats, connections, say, logged } = setup();
  const write = vi.spyOn(chats.delivery, "setLastSeen").mockImplementation(() => { throw new Error("disk full: n1"); });
  say("connected");
  expect(logged).toEqual(["the time of a connection could not be written down"]);
  write.mockRestore();
  say("signed_out");
  expect(connections.details("n1").lastSeenAt).toBe(NOW);
});
