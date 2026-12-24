import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { whatsappPhoneOf } from "../../shared/whatsapp-numbers.ts";
import { openChatStore } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent, WhatsAppRequest, WhatsAppRequestResult } from "./driver.ts";
import { createWhatsAppLinks, WA_MAX_OPEN_LINKS, WA_PHONE_CHECK_MS, type WhatsAppLinks, type WhatsAppLinksDeps } from "./links.ts";
import { openNumberRemovals } from "./number-removal.ts";
import { openNumbersConfig } from "./numbers-config.ts";

const NOW = 1_800_000_000_000;
const ADA = "ada", BOB = "bob";
const PHONE = "+15550100505";
const failed = (error: Extract<WhatsAppRequestResult, { ok: false }>["error"]): WhatsAppRequestResult => ({ ok: false, error, uncertain: false });

const cleanup: (() => unknown)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const run of cleanup.splice(0).reverse()) run();
});

/** The links on the real files, with a driver that the test answers. */
function setup(over: Partial<WhatsAppLinksDeps> = {}, dir?: string) {
  vi.useFakeTimers({ now: NOW });
  const wa = dir ?? join(mkdtempSync(join(tmpdir(), "seira-wa-links-")), "wa");
  if (!dir) cleanup.push(() => rmSync(join(wa, ".."), { recursive: true, force: true }));
  const chats = openChatStore({ dir: wa });
  cleanup.push(() => chats.close());
  const numbers = openNumbersConfig(wa);
  const listeners = new Set<(event: WhatsAppDriverEvent) => void>();
  const registered = new Map<string, string>();
  const requests: { command: WhatsAppRequest; answer: (result: WhatsAppRequestResult) => void }[] = [];
  const driver: Pick<WhatsAppDriver, "register" | "unregister" | "request" | "onEvent" | "status"> = {
    status: (number) => (registered.has(number) ? { state: registered.get(number) as "signed_out" } : undefined),
    register: (number, initial) => void registered.set(number, String(initial)),
    unregister(number) {
      registered.delete(number);
      for (const { command, answer } of requests) if (command.number === number) answer(failed("removed"));
    },
    request: (command) => new Promise((answer) => { requests.push({ command, answer }); }),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const removals = openNumberRemovals({ dir: wa, store: chats, numbers, driver, log });
  cleanup.push(() => removals.close());
  const addresses = new Map<string, string[]>(), expected: string[] = [], leaving = new Map<string, Promise<void>>();
  const links = createWhatsAppLinks({
    driver, numbers, removals, delivery: chats.delivery, imports: chats.imports, phones: { phone: (id) => whatsappPhoneOf(addresses.get(id) ?? []), expect: (id) => void expected.push(id), left: (id) => leaving.get(id) },
    runningTurns: () => new Map([["b1", 0], ["b2", 0]]),
    departments: () => new Map([["Care", new Set(["b2", "b1", "gone"])], ["Empty", new Set<string>()]]),
    log, ...over,
  });
  cleanup.push(() => links.stop());
  const linkRequests = () => requests.filter(({ command }) => command.type !== "logout");
  const onDisk = () => (existsSync(join(wa, "removals.json")) ? (JSON.parse(readFileSync(join(wa, "removals.json"), "utf8")) as { numbers: string[] }).numbers : []);
  return {
    wa, chats, numbers, removals, links, driver, registered, requests, linkRequests, addresses, expected, leaving, logged, onDisk,
    ids: () => numbers.read().numbers.map((number) => number.id),
    emit: (event: WhatsAppDriverEvent) => { for (const listener of listeners) listener(event); },
    qr: (number: string, code: string, expires_in = 20) => { for (const listener of listeners) listener({ type: "qr", id: "r", number, code, expires_in }); },
    logouts: () => requests.filter(({ command }) => command.type === "logout").map(({ command }) => command.number),
  };
}

const tick = () => vi.advanceTimersByTimeAsync(0);
function begun(result: ReturnType<WhatsAppLinks["start"]>): string {
  if (typeof result === "string") throw new Error(result);
  return result.id;
}

describe("linking a number", () => {
  it("shows each new code, and keeps the linked number with nobody to handle it", async () => {
    const { links, chats, linkRequests, qr, registered, ids, onDisk, wa, addresses } = setup();
    const onLinked = vi.fn();
    const id = begun(links.start(ADA, { method: "qr" }, onLinked));
    const { number } = linkRequests()[0]!.command;
    expect(linkRequests().map(({ command }) => command)).toEqual([{ type: "link_qr", number }]);
    expect(registered.get(number)).toBe("linking");
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
    // The next start removes it if this process ends now.
    expect(onDisk()).toEqual([number]);

    qr(number, "qr-one");
    expect(links.read(ADA, id)).toEqual({ phase: "code", method: "qr", code: "qr-one", expiresInMs: 20_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(links.read(ADA, id)).toMatchObject({ code: "qr-one", expiresInMs: 15_000 });
    qr(number, "qr-two");
    expect(links.read(ADA, id)).toMatchObject({ code: "qr-two", expiresInMs: 20_000 });
    expect(ids()).toEqual([]);
    expect(chats.imports.list()).toEqual([]);

    linkRequests()[0]!.answer({ ok: true });
    await tick();
    expect(links.read(ADA, id)).toEqual({ phase: "linked", number });
    addresses.set(number, ["123456789012345@lid", "15550100505:7@s.whatsapp.net"]);
    expect(links.read(ADA, id)).toEqual({ phase: "linked", number, phone: PHONE });
    expect(onLinked).toHaveBeenCalledOnce();
    expect(chats.imports.list()).toEqual([{ number, state: "running", messages: 0, chats: 0 }]);
    expect(ids()).toEqual([number]);
    expect(onDisk()).toEqual([]);
    expect(readFileSync(join(wa, "numbers.json"), "utf8")).not.toContain("1555");
  });

  it("counts the chats of the number from the start of the link", () => {
    const { links, linkRequests, chats } = setup();
    const seen = vi.spyOn(chats.delivery, "numberSeen");
    begun(links.start(ADA, { method: "qr" }));
    expect(seen).toHaveBeenCalledWith(linkRequests()[0]!.command.number);
  });

  it("asks for a pairing code with the digits of the phone", () => {
    const { links, linkRequests, emit } = setup();
    const id = begun(links.start(ADA, { method: "code", phone: PHONE }));
    const { number } = linkRequests()[0]!.command;
    expect(linkRequests()[0]!.command).toEqual({ type: "link_code", number, phone: "15550100505" });
    emit({ type: "pair_code", id: "r", number, code: "K7QD-2PXM", expires_in: 160 });
    expect(links.read(ADA, id)).toEqual({ phase: "code", method: "code", code: "K7QD-2PXM", expiresInMs: 160_000 });
  });

  it("waits for a program that has just started, and gives up after a while", async () => {
    const { links, linkRequests, ids } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    linkRequests()[0]!.answer(failed("unavailable"));
    await vi.advanceTimersByTimeAsync(300);
    expect(linkRequests()).toHaveLength(2);
    for (let tries = 1; tries < linkRequests().length + 1 && tries < 100; tries += 1) {
      linkRequests()[tries]?.answer(failed("unavailable"));
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "failed" });
    expect(ids()).toEqual([]);
  });

  it("never sends a link again whose end is not known", async () => {
    const { links, linkRequests, logouts } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    linkRequests()[0]!.answer({ ok: false, error: "child_exited", uncertain: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(linkRequests()).toHaveLength(1);
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "failed" });
    expect(logouts()).toEqual([linkRequests()[0]!.command.number]);
  });

  it("uses a new id for each number and each link", () => {
    const { links, linkRequests } = setup();
    const ids = new Set<string>();
    for (let round = 0; round < 20; round += 1) ids.add(begun(links.start(ADA, { method: "qr" })));
    for (const { command } of linkRequests()) ids.add(command.number);
    expect(ids.size).toBe(40);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe("who gets a code", () => {
  it("gives the code only to the person who started the link, and only for that link", () => {
    const { links, linkRequests, qr } = setup();
    const ada = begun(links.start(ADA, { method: "qr" }));
    qr(linkRequests()[0]!.command.number, "qr-of-ada");
    expect(links.read(BOB, ada)).toBeUndefined();
    expect(links.read(ADA, "another-id")).toBeUndefined();
    expect(links.cancel(BOB, ada)).toBe(false);
    expect(links.read(ADA, ada)).toMatchObject({ code: "qr-of-ada" });
  });

  it("keeps the links of two people apart", async () => {
    const { links, linkRequests, qr, ids } = setup();
    const ada = begun(links.start(ADA, { method: "qr" })), bob = begun(links.start(BOB, { method: "qr" }));
    const [first, second] = linkRequests();
    qr(first!.command.number, "qr-of-ada");
    expect(links.read(BOB, bob)).toEqual({ phase: "waiting" });
    qr(second!.command.number, "qr-of-bob");
    expect(links.read(ADA, ada)).toMatchObject({ code: "qr-of-ada" });
    expect(links.read(BOB, ada)).toBeUndefined();
    expect(links.cancel(ADA, ada)).toBe(true);
    second!.answer({ ok: true });
    await tick();
    expect(links.read(BOB, bob)).toMatchObject({ phase: "linked" });
    expect(ids()).toEqual([second!.command.number]);
  });

  it("drops the code when it runs out, also when nobody reads the link", async () => {
    const { links, linkRequests, qr } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    qr(linkRequests()[0]!.command.number, "qr-one", 20);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(links.read(ADA, id)).toMatchObject({ code: "qr-one" });
    await vi.advanceTimersByTimeAsync(1);
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
  });

  it("forgets a code with a timer, not only when somebody asks for it", async () => {
    // The clock stands still here, so only the timer can end the code.
    const { links, linkRequests, qr } = setup({ now: () => NOW });
    const id = begun(links.start(ADA, { method: "qr" }));
    qr(linkRequests()[0]!.command.number, "qr-one");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
  });

  it("does not show a code that ran out while the timers of this computer slept", () => {
    const { links, linkRequests, qr } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    qr(linkRequests()[0]!.command.number, "qr-one", 20);
    vi.setSystemTime(NOW + 20_000);
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
  });

  it("shows no code after the link ended, also when one comes late", async () => {
    const { links, linkRequests, qr } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    const { command, answer } = linkRequests()[0]!;
    qr(command.number, "qr-one");
    answer({ ok: true });
    await tick();
    qr(command.number, "qr-late");
    expect(links.read(ADA, id)).toEqual({ phase: "linked", number: command.number });
  });

  it("writes no code and no phone number to disk or to the log", async () => {
    const { links, linkRequests, emit, wa, logged } = setup();
    const id = begun(links.start(ADA, { method: "code", phone: PHONE }));
    const { command, answer } = linkRequests()[0]!;
    emit({ type: "pair_code", id: "r", number: command.number, code: "K7QD-2PXM", expires_in: 160 });
    const written = () => readdirSync(wa, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1")).join("");
    expect(written()).toContain(command.number);
    answer(failed("rejected"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "failed" });
    for (const secret of ["K7QD", "15550100505"]) {
      expect(written()).not.toContain(secret);
      expect(logged.join()).not.toContain(secret);
    }
  });
});

describe("a link that does not end well", () => {
  it("leaves no number behind when it is cancelled, and signs the phone out", async () => {
    const { links, linkRequests, qr, ids, onDisk, registered, logouts, requests } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    const { number } = linkRequests()[0]!.command;
    qr(number, "qr-one");
    expect(links.cancel(ADA, id)).toBe(true);
    expect(links.read(ADA, id)).toBeUndefined();
    expect(links.cancel(ADA, id)).toBe(false);
    await tick();
    expect(registered.has(number)).toBe(false);
    expect(logouts()).toEqual([number]);
    // The id stays on disk until WhatsApp confirmed it.
    expect(onDisk()).toEqual([number]);
    requests.at(-1)!.answer({ ok: true });
    await tick();
    expect([ids(), onDisk()]).toEqual([[], []]);
  });

  it("keeps no number when the cancel comes while the phone links it", async () => {
    const { links, linkRequests, ids, logouts } = setup();
    const onLinked = vi.fn();
    const id = begun(links.start(ADA, { method: "qr" }, onLinked));
    const { command, answer } = linkRequests()[0]!;
    answer({ ok: true });
    links.cancel(ADA, id);
    await tick();
    expect(ids()).toEqual([]);
    expect(onLinked).not.toHaveBeenCalled();
    expect(logouts()).toEqual([command.number]);
  });

  it("removes the number again when the cancel comes just after it was linked, but not once somebody handles it", async () => {
    const { links, linkRequests, ids, logouts } = setup();
    const link = async () => {
      const id = begun(links.start(ADA, { method: "qr" }));
      const { command, answer } = linkRequests().at(-1)!;
      answer({ ok: true });
      await tick();
      return { id, number: command.number };
    };
    const first = await link();
    expect(ids()).toEqual([first.number]);
    expect(links.cancel(ADA, first.id)).toBe(true);
    expect(ids()).toEqual([]);
    expect(logouts()).toEqual([first.number]);

    const second = await link();
    links.setUp(second.number, { holder: { kind: "bot", id: "b1", scope: "all" } });
    links.cancel(ADA, second.id);
    expect(ids()).toEqual([second.number]);
  });

  it("ends an open link when the same person starts another one, and keeps a number that was linked", async () => {
    const { links, linkRequests, qr, ids, logouts } = setup();
    const first = begun(links.start(ADA, { method: "qr" }));
    const old = linkRequests()[0]!.command.number;
    qr(old, "qr-one");
    begun(links.start(ADA, { method: "code", phone: PHONE }));
    expect(links.read(ADA, first)).toBeUndefined();
    expect(logouts()).toEqual([old]);
    const { command, answer } = linkRequests()[1]!;
    answer({ ok: true });
    await tick();
    begun(links.start(ADA, { method: "qr" }));
    expect(ids()).toEqual([command.number]);
  });

  it.each([
    ["expired", 60_000],
    ["expired", 58_500],
    ["failed", 5_000],
  ] as const)("says that it %s, and leaves no number behind", async (reason, after) => {
    const { links, linkRequests, qr, ids, logouts } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    const { command, answer } = linkRequests()[0]!;
    qr(command.number, "qr-one", 60);
    await vi.advanceTimersByTimeAsync(after);
    answer(failed("failed"));
    await tick();
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason });
    expect(ids()).toEqual([]);
    expect(logouts()).toEqual([command.number]);
  });

  it("does not start when its id cannot be written down", () => {
    const { links, linkRequests, registered, logged } = setup({ removals: { reserve: () => { throw new Error("disk full"); }, keep: () => {}, remove: () => {}, pending: () => [] } });
    expect(links.start(ADA, { method: "qr" })).toBe("failed");
    expect(linkRequests()).toEqual([]);
    expect(registered.size).toBe(0);
    expect(logged).toEqual(["a link could not be written down"]);
  });

  it("removes the number when it was linked but cannot be written down", async () => {
    const numbers = { read: () => ({ numbers: [] }), write: () => { throw new Error("disk full"); }, number: () => undefined };
    const { links, linkRequests, logouts } = setup({ numbers });
    const id = begun(links.start(ADA, { method: "qr" }));
    linkRequests()[0]!.answer({ ok: true });
    await tick();
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "failed" });
    expect(logouts()).toEqual([linkRequests()[0]!.command.number]);
  });

  it("removes at the next start what the server did not see to its end", async () => {
    const before = setup();
    begun(before.links.start(ADA, { method: "qr" }));
    const { command, answer } = before.linkRequests()[0]!;
    before.qr(command.number, "qr-one");
    before.links.stop();
    before.removals.close();
    answer({ ok: true });
    await tick();
    expect(before.ids()).toEqual([]);
    const after = setup({}, before.wa);
    await tick();
    expect(after.logouts()).toEqual([command.number]);
    after.requests[0]!.answer({ ok: true });
    await tick();
    expect(after.onDisk()).toEqual([]);
  });

  it("cancels only the link with that id", () => {
    const { links } = setup();
    const first = begun(links.start(ADA, { method: "qr" }));
    const second = begun(links.start(ADA, { method: "qr" }));
    expect(links.cancel(ADA, first)).toBe(false);
    expect(links.read(ADA, second)).toEqual({ phase: "waiting" });
  });

  it("asks the program for nothing more when the cancel comes while it waits for it", async () => {
    const { links, linkRequests } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    linkRequests()[0]!.answer(failed("unavailable"));
    await tick();
    links.cancel(ADA, id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(linkRequests()).toHaveLength(1);
  });

  it("stops working with the number also when its removal cannot be written down", () => {
    const remove = vi.fn(() => { throw new Error("disk"); });
    const { links, registered, logged } = setup({ removals: { reserve: () => {}, keep: () => {}, remove, pending: () => [] } });
    const id = begun(links.start(ADA, { method: "qr" }));
    expect(registered.size).toBe(1);
    expect(links.cancel(ADA, id)).toBe(true);
    expect(registered.size).toBe(0);
    expect(logged).toEqual(["a number could not be removed yet"]);
  });

  it("allows a small number of open links at the same time", () => {
    const { links } = setup();
    const ids = Array.from({ length: WA_MAX_OPEN_LINKS }, (_, index) => begun(links.start(`person ${index}`, { method: "qr" })));
    expect(links.start(BOB, { method: "qr" })).toBe("busy");
    links.cancel("person 0", ids[0]!);
    begun(links.start(BOB, { method: "qr" }));
  });

  it("starts nothing after a stop", () => {
    const { links, linkRequests } = setup();
    links.stop();
    expect(links.start(ADA, { method: "qr" })).toBe("failed");
    expect(linkRequests()).toEqual([]);
  });

  it("gives out no code after a stop", () => {
    const { links, linkRequests, qr } = setup();
    const id = begun(links.start(ADA, { method: "qr" }));
    qr(linkRequests()[0]!.command.number, "qr-one");
    links.stop();
    expect(links.read(ADA, id)).toBeUndefined();
  });
});

describe("a number whose phone is here already", () => {
  it("goes away again, and the person learns which number has the phone", async () => {
    const { links, linkRequests, ids, logouts, numbers } = setup();
    numbers.write({ numbers: [{ id: "n1", name: "Corner shop", holders: [], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30 }] });
    const onLinked = vi.fn();
    const id = begun(links.start(ADA, { method: "qr" }, onLinked));
    const { command, answer } = linkRequests()[0]!;
    links.checked(command.number, { result: "duplicate", of: "n1" });
    answer({ ok: true });
    await tick();
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "already_linked", name: "Corner shop" });
    expect(ids()).toEqual(["n1"]);
    expect(logouts()).toEqual([command.number]);
    expect(onLinked).not.toHaveBeenCalled();
  });

  it("goes away also when WhatsApp tells the phone after the link, but not later", async () => {
    const { links, linkRequests, ids, numbers, addresses } = setup();
    numbers.write({ numbers: [{ id: "n1", holders: [], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30 }] });
    addresses.set("n1", ["15550100505@s.whatsapp.net"]);
    const first = begun(links.start(ADA, { method: "qr" }));
    linkRequests()[0]!.answer({ ok: true });
    await tick();
    links.checked(linkRequests()[0]!.command.number, { result: "duplicate", of: "n1" });
    // The number has no name, so its phone names it.
    expect(links.read(ADA, first)).toEqual({ phase: "ended", reason: "already_linked", name: PHONE });
    expect(ids()).toEqual(["n1"]);

    begun(links.start(ADA, { method: "qr" }));
    const { command, answer } = linkRequests()[1]!;
    links.checked(command.number, { result: "own" });
    answer({ ok: true });
    await tick();
    links.checked(command.number, { result: "duplicate", of: "n1" });
    expect(ids()).toEqual(["n1", command.number]);
  });
});

describe("linking a number again", () => {
  /** `n1` is signed out, with a bot, and `n2` is connected. */
  function known(over: Partial<WhatsAppLinksDeps> = {}) {
    const context = setup(over);
    const holder = { id: "b1", kind: "bot", role: "answers", scope: "all" } as const;
    context.numbers.write({ numbers: ["n1", "n2"].map((id) => ({ id, name: `Shop ${id}`, holders: [holder], rules: [], groups: "mentioned" as const, privateChats: [], dailyLimit: 30 })) });
    context.registered.set("n1", "signed_out").set("n2", "connected");
    return { ...context, before: readFileSync(join(context.wa, "numbers.json"), "utf8"), after: () => readFileSync(join(context.wa, "numbers.json"), "utf8") };
  }

  it("keeps the id, the name and the bots of the number, and needs no new record", async () => {
    const { links, linkRequests, qr, before, after, onDisk, addresses } = known();
    addresses.set("n1", ["15550100505@s.whatsapp.net"]);
    const onLinked = vi.fn();
    const id = begun(links.start(ADA, { method: "code", phone: PHONE, number: "n1" }, onLinked));
    await tick();
    expect(linkRequests().map(({ command }) => command)).toEqual([{ type: "link_code", number: "n1", phone: "15550100505" }]);
    qr("n1", "code-one");
    expect(links.read(ADA, id)).toMatchObject({ phase: "code", code: "code-one" });
    links.checked("n1", { result: "own" });
    linkRequests()[0]!.answer({ ok: true });
    await tick();
    expect(links.read(ADA, id)).toEqual({ phase: "linked", number: "n1", phone: PHONE });
    expect(onLinked).toHaveBeenCalledOnce();
    expect([after(), onDisk()]).toEqual([before, []]);
  });

  it("is not done while the phone is not known, and signs it out after a short time", async () => {
    const { links, linkRequests, logouts, expected, before, after } = known();
    const id = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    linkRequests()[0]!.answer({ ok: true });
    await vi.advanceTimersByTimeAsync(WA_PHONE_CHECK_MS - 1);
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
    expect(expected).toEqual(["n1"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "failed" });
    expect(logouts()).toEqual(["n1"]);
    expect(after()).toBe(before);
  });

  it("ends the wait when WhatsApp told the phone", async () => {
    const { links, linkRequests } = known();
    const id = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    linkRequests()[0]!.answer({ ok: true });
    await tick();
    links.checked("n1", { result: "own" });
    await tick();
    expect(links.read(ADA, id)).toMatchObject({ phase: "linked" });
  });

  it.each([true, false])("refuses another phone, and keeps the number (told before the link ends: %s)", async (first) => {
    const { links, linkRequests, before, after } = known();
    const onLinked = vi.fn();
    const id = begun(links.start(ADA, { method: "qr", number: "n1" }, onLinked));
    await tick();
    if (first) links.checked("n1", { result: "other_phone" });
    linkRequests()[0]!.answer({ ok: true });
    await tick();
    if (!first) links.checked("n1", { result: "other_phone" });
    await vi.advanceTimersByTimeAsync(WA_PHONE_CHECK_MS);
    expect(links.read(ADA, id)).toEqual({ phase: "ended", reason: "other_phone" });
    expect(onLinked).not.toHaveBeenCalled();
    expect(after()).toBe(before);
  });

  it.each(["other_phone", "duplicate"] as const)("keeps the number when it was first linked from another window and the new phone is wrong (%s)", async (result) => {
    const { links, linkRequests, ids, registered, onDisk } = setup();
    const first = begun(links.start(BOB, { method: "qr" }));
    const { command, answer } = linkRequests()[0]!;
    links.checked(command.number, { result: "own" });
    answer({ ok: true });
    await tick();
    expect(links.read(BOB, first)).toMatchObject({ phase: "linked" });

    registered.set(command.number, "signed_out");
    const again = begun(links.start(ADA, { method: "qr", number: command.number }));
    await tick();
    links.checked(command.number, result === "duplicate" ? { result, of: "n9" } : { result });
    expect(links.read(ADA, again)).toMatchObject({ phase: "ended", reason: result === "duplicate" ? "already_linked" : "other_phone" });
    expect([ids(), onDisk()]).toEqual([[command.number], []]);
  });

  it("keeps the number when the phone is wrong while the driver tells it after a finished link", async () => {
    const { links, linkRequests, ids } = setup();
    begun(links.start(BOB, { method: "qr" }));
    const { command, answer } = linkRequests()[0]!;
    links.checked(command.number, { result: "own" });
    answer({ ok: true });
    await tick();
    links.checked(command.number, { result: "other_phone" });
    expect(ids()).toEqual([command.number]);
  });

  it("waits with a new link until the wrong phone is signed out", async () => {
    const { links, linkRequests, leaving, registered } = known();
    registered.delete("n1");
    let left = () => {};
    leaving.set("n1", new Promise((resolve) => { left = resolve; }));
    const id = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(linkRequests()).toEqual([]);
    expect(links.read(ADA, id)).toEqual({ phase: "waiting" });
    left();
    await tick();
    expect(linkRequests()).toHaveLength(1);
  });

  it("keeps the waits of two numbers apart, and lets nobody start a third link in between", async () => {
    const { links, linkRequests, registered } = known();
    registered.set("n2", "signed_out");
    const one = begun(links.start(ADA, { method: "qr", number: "n1" })), two = begun(links.start(BOB, { method: "qr", number: "n2" }));
    await tick();
    for (const { answer } of linkRequests()) answer({ ok: true });
    await tick();
    expect(links.start("cat", { method: "qr", number: "n2" })).toBe("busy");
    links.checked("n1", { result: "own" });
    await tick();
    expect(links.read(ADA, one)).toMatchObject({ phase: "linked" });
    expect(links.read(BOB, two)).toEqual({ phase: "waiting" });
    links.checked("n2", { result: "own" });
    await tick();
    expect(links.read(BOB, two)).toMatchObject({ phase: "linked" });
  });

  it("does not let an earlier link hear about a new one, also when its own phone was never told", async () => {
    const { links, linkRequests, ids, registered } = setup();
    begun(links.start(BOB, { method: "qr" }));
    const { command, answer } = linkRequests()[0]!;
    answer({ ok: true });
    await tick();
    registered.set(command.number, "signed_out");
    begun(links.start(ADA, { method: "qr", number: command.number }));
    links.checked(command.number, { result: "other_phone" });
    expect(ids()).toEqual([command.number]);
  });

  it("never removes the number: not when it fails, when it is cancelled, or when it was linked", async () => {
    const { links, linkRequests, before, after, onDisk, logouts, registered } = known();
    const failing = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    linkRequests()[0]!.answer(failed("rejected"));
    await tick();
    expect(links.read(ADA, failing)).toEqual({ phase: "ended", reason: "failed" });
    expect(logouts()).toEqual([]);

    const cancelled = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    expect(links.cancel(ADA, cancelled)).toBe(true);
    // A phone that linked it in the last moment is signed out.
    expect(logouts()).toEqual(["n1"]);
    expect([after(), onDisk(), registered.has("n1")]).toEqual([before, [], true]);
  });

  it("waits with a new link for the sign-out of the one that was cancelled", async () => {
    const { links, linkRequests, requests } = known();
    const first = begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    links.cancel(ADA, first);
    begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    expect(linkRequests()).toHaveLength(1);
    requests.find(({ command }) => command.type === "logout")!.answer({ ok: true });
    await tick();
    expect(linkRequests()).toHaveLength(2);
  });

  it("is only for a number that is here, that is signed out, and that nobody else links now", async () => {
    const { links, linkRequests, removals, numbers } = known();
    expect(links.start(ADA, { method: "qr", number: "other" })).toBe("no_number");
    expect(links.start(ADA, { method: "qr", number: "n2" })).toBe("not_signed_out");
    begun(links.start(ADA, { method: "qr", number: "n1" }));
    await tick();
    expect(links.start(BOB, { method: "qr", number: "n1" })).toBe("busy");
    expect(linkRequests()).toHaveLength(1);
    // The same person can start again, for example with the other method.
    begun(links.start(ADA, { method: "code", phone: PHONE, number: "n1" }));
    // The records of a removed number can stay for a moment, when they could not be written.
    const record = numbers.read();
    removals.remove("n1");
    numbers.write(record);
    expect(links.start(ADA, { method: "qr", number: "n1" })).toBe("no_number");
  });
});

describe("the name and the first holder", () => {
  const numbered = (over: Partial<WhatsAppLinksDeps> = {}, holders: unknown[] = []) => {
    const context = setup(over);
    writeFileSync(join(context.wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders }, { id: "n2", holders: [] }] }));
    return { ...context, record: () => context.numbers.number("n1") };
  };

  it("saves a bot, and leaves the other number alone", () => {
    const { links, record, numbers } = numbered();
    expect(links.setUp("n1", { name: "Corner shop", holder: { kind: "bot", id: "b1", scope: "new" } })).toBe("saved");
    expect(record()).toMatchObject({ name: "Corner shop", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "new" }] });
    expect(numbers.number("n2")).toMatchObject({ holders: [] });
  });

  it("saves a department with the bots that are in it now", () => {
    const { links, record } = numbered();
    expect(links.setUp("n1", { holder: { kind: "department", id: "Care", scope: "all", pick: "turns" } })).toBe("saved");
    expect(record()!.holders).toEqual([{ id: "Care", kind: "department", role: "answers", scope: "all", pick: "turns", members: ["b2", "b1"] }]);
    expect(record()).not.toHaveProperty("name");
  });

  it("saves a name alone", () => {
    const { links, record } = numbered();
    expect(links.setUp("n1", { name: "Corner shop", holder: null })).toBe("saved");
    expect(record()).toMatchObject({ name: "Corner shop", holders: [] });
  });

  it("refuses a number, a bot and a department that are not there", () => {
    const { links, record } = numbered();
    expect(links.setUp("n9", { holder: null })).toBe("no_number");
    expect(links.setUp("n1", { holder: { kind: "bot", id: "gone", scope: "all" } })).toBe("no_holder");
    for (const id of ["gone", "Empty"]) expect(links.setUp("n1", { holder: { kind: "department", id, scope: "all", pick: "free" } })).toBe("no_holder");
    expect(record()!.holders).toEqual([]);
  });

  it.each([
    ["a bot with chosen chats", { kind: "bot", id: "b1", scope: "chosen" }],
    ["a department with chosen chats", { kind: "department", id: "Care", scope: "chosen", pick: "turns" }],
  ] as const)("takes %s twice", (_name, holder) => {
    const { links, record } = numbered();
    expect(links.setUp("n1", { holder })).toBe("saved");
    const saved = record();
    expect(links.setUp("n1", { holder })).toBe("saved");
    expect(record()).toEqual(saved);
  });

  it("takes a department twice also when its bots changed or left meanwhile, and keeps the bots that were saved", () => {
    const bots = new Set(["b1", "b2"]);
    const { links, record } = numbered({ departments: () => new Map([["Care", bots]]) });
    const holder = { kind: "department", id: "Care", scope: "all", pick: "free" } as const;
    expect(links.setUp("n1", { holder })).toBe("saved");
    for (const gone of ["b2", "b1"]) {
      bots.delete(gone);
      expect(links.setUp("n1", { holder })).toBe("saved");
    }
    expect(record()!.holders[0]!.members).toEqual(["b1", "b2"]);
    expect(links.setUp("n1", { holder: { ...holder, pick: "turns" } })).toBe("already_set");
    expect(links.setUp("n1", { holder: { ...holder, scope: "new" } })).toBe("already_set");
  });

  it("takes the same answer twice, and does not replace a holder", () => {
    const { links, record } = numbered();
    const setUp = { name: "Shop", holder: { kind: "bot", id: "b1", scope: "all" } } as const;
    expect([links.setUp("n1", setUp), links.setUp("n1", setUp)]).toEqual(["saved", "saved"]);
    expect(links.setUp("n1", { holder: { kind: "bot", id: "b2", scope: "all" } })).toBe("already_set");
    expect(links.setUp("n1", { holder: null })).toBe("already_set");
    expect(record()!.holders.map((holder) => holder.id)).toEqual(["b1"]);
  });
});
