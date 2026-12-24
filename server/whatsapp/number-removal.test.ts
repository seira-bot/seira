import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type ChatStore, openChatStore } from "./chat-store.ts";
import type { WhatsAppRequest, WhatsAppRequestResult } from "./driver.ts";
import { type NumberRemovals, openNumberRemovals } from "./number-removal.ts";
import { openNumbersConfig, type WaNumber } from "./numbers-config.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";

const chat = "1555010001@s.whatsapp.net";
const shared = "a".repeat(64);
const own = "b".repeat(64);
const OK: WhatsAppRequestResult = { ok: true };
const failed = (error: Extract<WhatsAppRequestResult, { ok: false }>["error"]): WhatsAppRequestResult => ({ ok: false, error, uncertain: false });

const folders: string[] = [];
const closers: (() => unknown)[] = [];

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) await close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const record = (id: string): WaNumber => ({ id, holders: [{ id: "bot-a", kind: "bot", role: "answers", scope: "all" }], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 10 });

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "seira-wa-remove-"));
  folders.push(root);
  return join(root, "wa");
}

/** Two numbers with the same chat and one shared file. The first one also has a file of its own. */
function seed(dir = folder()) {
  const store = openChatStore({ dir });
  closers.push(() => store.close());
  const numbers = openNumbersConfig(dir);
  numbers.write({ numbers: [record("n1"), record("n2")] });
  const message = { chat, sender: chat, from_me: false, at: 1_000, kind: "image" as const, text: "pineapple" };
  const media = (sha256: string) => ({ mime: "image/png", size: 3, sha256, ref: "handle" });
  for (const number of ["n1", "n2"]) store.store(number, { ...message, id: "M1", media: media(shared) }, "live");
  store.store("n1", { ...message, id: "M2", media: media(own) }, "live");
  for (const sha256 of [shared, own]) writeFileSync(join(store.mediaDir, sha256), "png");
  return { dir, store, numbers };
}

function engine(...answers: WhatsAppRequestResult[]) {
  const calls: string[] = [];
  const driver = {
    unregister: (number: string): void => { calls.push(`unregister ${number}`); },
    request: async (command: WhatsAppRequest) => {
      calls.push(`${command.type} ${command.number}`);
      return answers.length > 1 ? answers.shift()! : answers[0]!;
    },
  };
  return { driver, calls };
}

function open(context: { dir: string; store: ChatStore; numbers: ReturnType<typeof openNumbersConfig> }, driver: ReturnType<typeof engine>["driver"]) {
  const lines: string[] = [];
  const removals: NumberRemovals = openNumberRemovals({ ...context, driver, log: (line) => lines.push(line) });
  closers.push(() => removals.close());
  return { removals, lines };
}

const onDisk = (dir: string) => JSON.parse(readFileSync(join(dir, "removals.json"), "utf8")) as unknown;

describe("removal of a number (AC-43)", () => {
  it("deletes its records, chats and files at once, signs the device out, and keeps the other number", async () => {
    const context = seed();
    const { driver, calls } = engine(OK);
    const { removals } = open(context, driver);
    removals.remove("n1");

    expect(context.store.messages("n1", chat)).toEqual([]);
    expect(context.store.search("n1", "pineapple")).toEqual([]);
    expect(context.numbers.read().numbers.map((number) => number.id)).toEqual(["n2"]);
    expect(existsSync(join(context.store.mediaDir, own))).toBe(false);
    expect(existsSync(join(context.store.mediaDir, shared))).toBe(true);
    expect(context.store.messages("n2", chat)).toHaveLength(1);

    await removals.settled();
    // The driver ends every request of a number that it forgets, so the logout comes after that.
    expect(calls).toEqual(["unregister n1", "logout n1"]);
    expect(removals.pending()).toEqual([]);
    expect(onDisk(context.dir)).toEqual({ numbers: [] });
  });

  it("writes the removal down before it deletes anything, and deletes nothing when it cannot", () => {
    const context = seed();
    const { driver, calls } = engine(OK);
    const store = { mediaDir: context.store.mediaDir, clearRemovedText: () => context.store.clearRemovedText(), removeNumber: vi.fn((number: string) => {
      expect(onDisk(context.dir)).toEqual({ numbers: ["n1"] });
      return context.store.removeNumber(number);
    }) };
    const { removals } = open({ ...context, store: store as unknown as ChatStore }, driver);
    removals.remove("n1");
    expect(store.removeNumber).toHaveBeenCalledOnce();
    if (process.platform !== "win32") expect(statSync(join(context.dir, "removals.json")).mode & 0o777).toBe(0o600);

    const blocked = join(folder(), "..", "blocked");
    writeFileSync(blocked, "a file where the folder must be");
    const other = open({ ...context, dir: blocked }, driver);
    calls.length = 0;
    expect(() => other.removals.remove("n2")).toThrow();
    expect(calls).toEqual([]);
    expect(other.removals.pending()).toEqual([]);
    expect(context.store.messages("n2", chat)).toHaveLength(1);
    expect(context.numbers.number("n2")).toBeDefined();
  });

  it("finishes the removal at the next start when the engine was down", async () => {
    const context = seed();
    const down = engine(failed("unavailable"));
    const before = open(context, down.driver);
    before.removals.remove("n1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(context.store.messages("n1", chat)).toEqual([]);
    expect(before.removals.pending()).toEqual(["n1"]);
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1"] });
    before.removals.close();
    const sent = down.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(down.calls).toHaveLength(sent);

    const up = engine(OK);
    const after = open(context, up.driver);
    expect(after.removals.pending()).toEqual(["n1"]);
    await after.removals.settled();
    expect(up.calls).toEqual(["unregister n1", "logout n1"]);
    expect(onDisk(context.dir)).toEqual({ numbers: [] });
    expect(open(context, engine(OK).driver).removals.pending()).toEqual([]);
  });

  it("deletes at the next start what the process did not delete before it ended", () => {
    const context = seed();
    writeFileSync(join(context.dir, "removals.json"), JSON.stringify({ numbers: ["n1"] }));
    open(context, engine(failed("shutting_down")).driver);
    expect(context.store.messages("n1", chat)).toEqual([]);
    expect(context.numbers.number("n1")).toBeUndefined();
    expect(existsSync(join(context.store.mediaDir, own))).toBe(false);
    expect(context.numbers.number("n2")).toBeDefined();
  });

  it.each(["unavailable", "shutting_down", "timeout", "child_exited", "rejected", "busy", "rate_limited", "failed"] as const)("tries the logout again after %s", async (error) => {
    const context = seed();
    const { driver, calls } = engine(failed(error), OK);
    const { removals } = open(context, driver);
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(999);
    expect(removals.pending()).toEqual(["n1"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["unregister n1", "logout n1", "logout n1"]);
    expect(removals.pending()).toEqual([]);
  });

  it("waits longer after each try, at most a minute", async () => {
    const context = seed();
    const { driver, calls } = engine(failed("unavailable"));
    const { removals } = open(context, driver);
    removals.remove("n1");
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(63_000);
    expect(calls.filter((call) => call === "logout n1")).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.filter((call) => call === "logout n1")).toHaveLength(8);
  });

  it("is finished when the number has no linked device any more", async () => {
    const context = seed();
    const { removals } = open(context, engine(failed("not_linked")).driver);
    removals.remove("n1");
    await removals.settled();
    expect(removals.pending()).toEqual([]);
  });

  it("deletes the chats and signs out also when numbers.json is broken, and stays pending until its record is gone", async () => {
    const context = seed();
    const good = readFileSync(context.numbers.file, "utf8");
    writeFileSync(context.numbers.file, "{");
    const removeNumber = vi.spyOn(context.store, "removeNumber");
    const clear = vi.spyOn(context.store, "clearRemovedText");
    const { driver, calls } = engine(OK);
    const { removals } = open(context, driver);
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(context.store.messages("n1", chat)).toEqual([]);
    expect(removals.pending()).toEqual(["n1"]);
    expect(readFileSync(context.numbers.file, "utf8")).toBe("{");
    writeFileSync(context.numbers.file, good);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(removals.pending()).toEqual([]);
    expect(context.numbers.read().numbers.map((number) => number.id)).toEqual(["n2"]);
    expect(calls.filter((call) => call === "logout n1")).toHaveLength(1);
    expect(removeNumber).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
  });

  it("tries the deletion of the chats again when the store failed", async () => {
    const context = seed();
    let broken = true;
    const store = { mediaDir: context.store.mediaDir, clearRemovedText: () => context.store.clearRemovedText(), removeNumber: (number: string) => {
      if (broken) throw new Error(`${number} pineapple`);
      return context.store.removeNumber(number);
    } };
    const { removals, lines } = open({ ...context, store: store as unknown as ChatStore }, engine(OK).driver);
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(500);
    expect(removals.pending()).toEqual(["n1"]);
    broken = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(removals.pending()).toEqual([]);
    expect(context.store.messages("n1", chat)).toEqual([]);
    expect(lines).toEqual(["the chats could not be deleted yet", "a removal is not finished yet: it is tried again"]);
  });

  it("keeps each unfinished removal on disk while another one finishes", async () => {
    const context = seed();
    const linked = new Set(["n1", "n2"]);
    const { driver } = engine(OK);
    const { removals } = open(context, { ...driver, request: async ({ number }) => (linked.has(number) ? failed("unavailable") : OK) });
    removals.remove("n1");
    removals.remove("n2");
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1", "n2"] });
    linked.delete("n1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(removals.pending()).toEqual(["n2"]);
    expect(onDisk(context.dir)).toEqual({ numbers: ["n2"] });
    linked.delete("n2");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onDisk(context.dir)).toEqual({ numbers: [] });
  });

  it("finishes a removal of an id that the engine can never have had, and goes on after any other `invalid`", async () => {
    const context = seed();
    context.numbers.write({ numbers: [record("Shop 1"), record("n1")] });
    const { driver, calls } = engine(failed("invalid"));
    const { removals } = open(context, driver);
    removals.remove("Shop 1");
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(removals.pending()).toEqual(["n1"]);
    expect(calls).not.toContain("logout Shop 1");
    expect(context.numbers.read().numbers).toEqual([]);
  });

  it("deletes the files before it rewrites the store, and repeats only the rewrite when that fails", async () => {
    const context = seed();
    const removeNumber = vi.spyOn(context.store, "removeNumber");
    const read = vi.spyOn(context.numbers, "read");
    const clear = vi.spyOn(context.store, "clearRemovedText").mockImplementationOnce(() => {
      expect(existsSync(join(context.store.mediaDir, own))).toBe(false);
      throw new Error("disk full");
    });
    const { removals } = open(context, engine(OK).driver);
    removals.remove("n1");
    expect(clear).toHaveBeenCalledOnce();
    expect(existsSync(join(context.store.mediaDir, own))).toBe(false);
    expect(existsSync(join(context.store.mediaDir, shared))).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(removals.pending()).toEqual(["n1"]);
    await vi.advanceTimersByTimeAsync(500);
    expect(removals.pending()).toEqual([]);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(removeNumber).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  });

  it("removes a reserved number at the next start, unless it was kept", async () => {
    const context = seed();
    const first = open(context, engine(OK).driver);
    for (const id of ["n1", "n2"]) first.removals.reserve(id);
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1", "n2"] });
    expect(first.removals.pending()).toEqual([]);
    first.removals.keep("n2");
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1"] });
    first.removals.close();
    const { driver, calls } = engine(OK);
    open(context, driver);
    expect(context.numbers.read().numbers.map((number) => number.id)).toEqual(["n2"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["unregister n1", "logout n1"]);
  });

  it("keeps a reserved number on disk while another removal finishes, and removes it when asked", async () => {
    const context = seed();
    const { removals } = open(context, engine(OK).driver);
    removals.reserve("n2");
    removals.remove("n1");
    await vi.advanceTimersByTimeAsync(0);
    expect(removals.pending()).toEqual([]);
    expect(onDisk(context.dir)).toEqual({ numbers: ["n2"] });
    removals.remove("n2");
    await vi.advanceTimersByTimeAsync(0);
    expect(onDisk(context.dir)).toEqual({ numbers: [] });
    expect(context.numbers.read().numbers).toEqual([]);
  });

  it("writes nothing more after it was closed, also when the answer to a logout is still on its way", async () => {
    const context = seed();
    let answer: (result: WhatsAppRequestResult) => void = () => {};
    const { driver } = engine(OK);
    const { removals } = open(context, { ...driver, request: () => new Promise((resolve) => { answer = resolve; }) });
    removals.remove("n1");
    const settled = removals.settled();
    removals.close();
    await settled;
    answer(OK);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1"] });
    for (const change of ["remove", "reserve", "keep"] as const) expect(() => removals[change]("n2"), change).toThrow();
    expect(onDisk(context.dir)).toEqual({ numbers: ["n1"] });
    expect(context.numbers.number("n2")).toBeDefined();
  });

  it("refuses a file that does not parse, and keeps it", () => {
    const context = seed();
    const file = join(context.dir, "removals.json");
    for (const text of ["{", "[]", "null", '{"numbers":"n1"}', '{"numbers":[1]}', '{"numbers":[""]}']) {
      writeFileSync(file, text);
      expect(() => open(context, engine(OK).driver)).toThrow(/^wa\/removals\.json: /);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
  });

  it("signs the device out through the real driver, which never shows the number again", async () => {
    vi.useRealTimers();
    const context = seed();
    const log = join(context.dir, "..", "received.jsonl");
    const driver = createWhatsAppSupervisor({
      executable: process.execPath,
      args: [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--numbers=n1,n2", `--log=${log}`],
      dataDir: context.dir,
    });
    closers.push(() => driver.stop());
    writeFileSync(join(context.dir, "removals.json"), JSON.stringify({ numbers: ["n1"] }));
    const { removals } = open(context, driver);
    const seen = new Set<string>();
    driver.onStatus((number, status) => { if (status) seen.add(number); });
    driver.register("n2");
    driver.start();
    await removals.settled();
    expect(removals.pending()).toEqual([]);
    expect(readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as object)).toEqual([
      { type: "numbers", numbers: ["n2"] },
      expect.objectContaining({ type: "logout" }),
    ]);
    expect([...seen]).toEqual(["n2"]);
    expect([...driver.statuses().keys()]).toEqual(["n2"]);
  }, 20_000);
});
