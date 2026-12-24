import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openChatStore } from "./chat-store.ts";
import { WA_IMPORT_QUIET_MS } from "./import-progress.ts";

const NOW = 1_800_000_000_000;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-import-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: NOW };
  const open = () => {
    const chats = openChatStore({ dir, now: () => clock.now });
    cleanup.push(() => { try { chats.close(); } catch {} });
    return chats;
  };
  return { dir, clock, open };
}

const old = (id: string, chat: string, more: Record<string, unknown> = {}) => ({ chat, id, sender: chat, from_me: false, at: NOW - 1_000, kind: "text" as const, text: `words of ${id}`, ...more });
const ANN = "1555010001@s.whatsapp.net", BEN = "1555010002@s.whatsapp.net";

describe("the import of older messages", () => {
  it("starts with the link, counts the stored messages and chats, and ends with the last batch", () => {
    const chats = setup().open();
    expect(chats.imports.list()).toEqual([]);
    chats.imports.begin("n1");
    expect(chats.imports.list()).toEqual([{ number: "n1", state: "running", messages: 0, chats: 0 }]);
    chats.storeMany("n1", [old("A1", ANN), old("A2", ANN), old("B1", BEN)], "history");
    chats.store("n1", old("A3", ANN), "live");
    chats.store("n1", { chat: BEN, id: "B1", sender: BEN, from_me: false, at: NOW, kind: "text", change: "delete" }, "live");
    chats.storeMany("n2", [old("C1", BEN)], "history");
    chats.imports.batch("n1", false);
    expect(chats.imports.list()).toEqual([{ number: "n1", state: "running", messages: 2, chats: 1 }]);
    chats.storeMany("n1", [old("B2", BEN)], "history");
    chats.imports.batch("n1", true);
    expect(chats.imports.list()).toEqual([{ number: "n1", state: "done", messages: 3, chats: 2 }]);
  });

  it("goes on with the right counts after a restart in the middle", () => {
    const { open, clock } = setup();
    const before = open();
    before.imports.begin("n1");
    before.storeMany("n1", [old("A1", ANN)], "history");
    before.imports.batch("n1", false);
    before.close();
    clock.now += 24 * 3_600_000;
    const after = open();
    expect(after.imports.list()).toEqual([{ number: "n1", state: "running", messages: 1, chats: 1 }]);
    after.storeMany("n1", [old("B1", BEN)], "history");
    after.imports.batch("n1", true);
    after.close();
    expect(open().imports.list()).toEqual([{ number: "n1", state: "done", messages: 2, chats: 2 }]);
  });

  it("says stopped when nothing came for a while, and runs again with the next batch", () => {
    const { open, clock } = setup();
    const { imports } = open();
    imports.begin("n1");
    clock.now += WA_IMPORT_QUIET_MS - 1;
    expect(imports.list()[0]!.state).toBe("running");
    clock.now += 1;
    expect(imports.list()[0]!.state).toBe("stopped");
    imports.batch("n1", false);
    expect(imports.list()[0]!.state).toBe("running");
  });

  it("stays closed once the person closed it, also after more batches and a restart", () => {
    const { open } = setup();
    const chats = open();
    chats.imports.begin("n1");
    chats.imports.begin("n2");
    expect(chats.imports.list().map(({ number }) => number)).toEqual(["n2", "n1"]);
    expect(chats.imports.close("n1")).toBe(true);
    expect(chats.imports.close("n1")).toBe(false);
    expect(chats.imports.close("other")).toBe(false);
    chats.imports.batch("n1", true);
    expect(chats.imports.list().map(({ number }) => number)).toEqual(["n2"]);
    chats.close();
    expect(open().imports.list().map(({ number }) => number)).toEqual(["n2"]);
  });

  it("goes with the number, and a late batch does not bring it back", () => {
    const { open } = setup();
    const chats = open();
    chats.imports.begin("n1");
    chats.removeNumber("n1");
    chats.imports.batch("n1", false);
    chats.imports.begin("n1");
    expect(chats.imports.list()).toEqual([]);
    chats.close();
    expect(open().imports.list()).toEqual([]);
  });
});
