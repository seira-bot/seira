import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentAuthor } from "../../shared/document.ts";
import { addHeldSecretScrubber } from "../../shared/redact.ts";
import { startFakeGuestService, type FakeGuestService } from "../testing/fake-guest-service.ts";
import { newGuestCredential } from "./guest-channel.ts";
import { createGuestSessions, GUEST_SESSIONS_FILE, type GuestSessions } from "./guest-sessions.ts";
import { newSecrets, runSecretCheck, type RunSecretCheck } from "./secret-check-job.ts";
import { checkSecrets, shownIn } from "./secret-check.ts";
import { openDocumentStore, type DocumentStore } from "./store.ts";

const ADA: DocumentAuthor = { kind: "person", id: "ada" };
const PASS = "hunter2xyz9", OTHER = "correct7horse";
const credential = newGuestCredential();
const here: RunSecretCheck = async (input) => checkSecrets(input);

let dir: string, id: string, service: FakeGuestService, store: DocumentStore, guests: GuestSessions;
let run: RunSecretCheck, checks: number, told: string[], logs: string[], count = 0;

function boot(): void {
  let sessions: GuestSessions | undefined;
  store = openDocumentStore(dir, { guestsWrite: true, onChanged: (changed) => sessions?.changed(changed) });
  sessions = guests = createGuestSessions({
    dataDir: dir, store, on: true, versionMs: 40, againMs: 60, log: (line) => logs.push(line), held: (one) => told.push(one),
    check: (input) => { checks += 1; return run(input); }, channel: { origin: service.origin, credential: () => credential, retryMs: 10, retryMaxMs: 40 },
  });
}
const shut = () => { guests.close(); store.close(); };
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "guest-holds-"));
  run = here;
  checks = 0;
  told = [];
  logs = [];
  service = await startFakeGuestService(credential);
  boot();
  id = store.create({ threadId: "t1", title: "Plan", creator: ADA })!.id;
  mine([insert("a"), insert("b"), insert("c")]);
});
afterEach(async () => {
  shut();
  await service.stop();
  rmSync(dir, { recursive: true, force: true });
});

const insert = (text: string) => ({ op: "insert", block: { type: "paragraph", text } });
const set = (block: string, text: string) => ({ op: "update", id: block, set: { text } });
const seq = () => store.summary(id)!.seq;
const mine = (ops: unknown[], title?: string) => expect(store.write(id, { author: ADA, base: seq(), ops, ...(title ? { title } : {}) })).toMatchObject({ ok: true });
const begin = (more: { seq?: number; allow?: string[]; may?: () => boolean } = {}) => guests.start(id, { seq: seq(), may: () => true, ...more });
const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 8_000, interval: 5 });
const latest = () => service.of("version").at(-1);
const held = () => guests.status(id)?.held;
const heldTexts = () => held()?.found.map((one) => one.text);
const shown = () => until(() => expect(latest()?.seq).toBe(seq()));
const settle = () => new Promise((done) => setTimeout(done, 150));
async function open(): Promise<string> {
  expect(await begin()).toEqual({ ok: true });
  await shown();
  return service.of("open").at(-1)!.session;
}
async function write(session: string, ops: unknown, more: object = {}): Promise<number | string> {
  const before = service.of("result").length;
  service.send({ type: "write", session, writeId: `tab-of-one-page_${++count}`, editor: "guest-1", tab: "tab-of-one-page", base: latest()!.seq, ops, ...more });
  await until(() => expect(service.of("result").length).toBeGreaterThan(before));
  const answer = service.of("result").at(-1)!;
  return "seq" in answer ? answer.seq : answer.code;
}

describe("turning editing on", () => {
  it("waits while the document shows what looks like a password or key, in any text of it, and names it", async () => {
    mine([set("b1", `The password: **${PASS}**`), { op: "insert", block: { type: "table", rows: [["Name", "Password"], ["ada", "blue bird"]] } }, { op: "insert", block: { type: "paragraph", text: `[site](https://ada:${OTHER}@example.com/x)` } }], `Token ${PASS}`);
    const answer = await begin();
    expect(answer).toMatchObject({ ok: false, code: "secrets", more: 0, found: expect.arrayContaining([{ block: null, text: PASS }, { block: "b4", text: "blue bird" }, { block: "b5", text: expect.stringContaining(OTHER) }]) });
    expect([guests.status(id), service.dials]).toEqual([null, []]);
    const texts = answer.ok || answer.code !== "secrets" ? [] : answer.found.map((one) => one.text);
    expect(await begin({ allow: texts.filter((text) => text !== PASS) })).toMatchObject({ code: "secrets", found: expect.arrayContaining([{ block: "b1", text: PASS }]) });
    expect(await begin({ allow: texts })).toEqual({ ok: true });
    await shown();
    expect(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).not.toMatch(new RegExp(`${PASS}|blue bird|${OTHER}`));
  });

  it("starts once the text is gone", async () => {
    mine([set("b1", `password: ${PASS}`)]);
    expect(await begin()).toMatchObject({ code: "secrets" });
    mine([set("b1", "in the safe")]);
    expect(await begin()).toEqual({ ok: true });
  });

  it("shows only the version that the person saw, and that was checked", async () => {
    expect(await begin({ seq: seq() - 1 })).toEqual({ ok: false, code: "document_changed" });
    run = async (input) => { mine([set("b1", `password: ${PASS}`)]); return here(input); };
    expect(await begin()).toEqual({ ok: false, code: "document_changed" });
    expect(service.dials).toEqual([]);
  });

  it("starts nothing when it was stopped during the check, when the person may not any more, or without a check", async () => {
    run = async (input) => { expect(guests.stop(id)).toBe(true); return here(input); };
    expect(await begin()).toEqual({ ok: false, code: "cancelled" });
    run = here;
    expect(await begin({ may: () => false })).toEqual({ ok: false, code: "cancelled" });
    run = async () => { throw new Error("no memory"); };
    expect(await begin()).toEqual({ ok: false, code: "check_failed" });
    expect([guests.status(id), guests.stop(id), service.dials]).toEqual([null, false, []]);
  });
});

describe("a change of the owner's while guests edit", () => {
  it("waits when it adds a finding: no version goes out, and every write of a guest gets one answer", async () => {
    const session = await open(), sent = service.of("version").length;
    mine([set("b2", `password: ${PASS}`)]);
    await until(() => expect(held()).toEqual({ found: [{ block: "b2", text: PASS }], more: 0, failed: false }));
    expect(told).toEqual([id]);
    for (const ops of [[set("b1", "g")], [set("b2", PASS)], "no ops", [insert(`password=${PASS}`)]]) expect(await write(session, ops)).toBe("on_hold");
    expect(await write(session, [set("b1", "g")], { base: 999, writeId: "wrong-of-one-page_1" })).toBe("on_hold");
    mine([set("b3", "more")]);
    await settle();
    expect([service.of("version").length, service.raw.join().includes(PASS)]).toEqual([sent, false]);

    mine([set("b2", "in the safe")]);
    await shown();
    expect([held(), told]).toEqual([undefined, expect.arrayContaining([id, id])]);
    expect(await write(session, [set("b1", "g")])).toBe(seq());
  });

  it("goes out once the person allows that text, which then stays allowed, also after a restart", async () => {
    await open();
    mine([set("b2", `password: ${PASS}`), set("b3", `password: ${OTHER}`)]);
    await until(() => expect(heldTexts()?.sort()).toEqual([OTHER, PASS]));
    expect([guests.allow(id, ["something else"]), guests.allow(id, [PASS])]).toEqual([false, true]);
    expect(heldTexts(), "before the next check").toEqual([OTHER]);
    await settle();
    expect(heldTexts()).toEqual([OTHER]);
    expect(service.raw.join()).not.toContain(PASS);
    guests.allow(id, [OTHER]);
    await shown();
    expect(guests.allow(id, [OTHER])).toBe(false);
    shut();
    boot();
    mine([set("b1", `The password: ${PASS} is new here`)]);
    await shown();
    mine([set("b1", "password: another4one")]);
    await until(() => expect(heldTexts()).toEqual(["another4one"]));
  });

  it("is checked again after a restart that came before it was", async () => {
    await open();
    shut();
    boot();
    mine([set("b2", `password: ${PASS}`)]);
    await until(() => expect(heldTexts()).toEqual([PASS]));
    shut();
    boot();
    await until(() => expect(heldTexts()).toEqual([PASS]));
    expect(service.raw.join()).not.toContain(PASS);
  });

  it("waits for a new title and for a key over several blocks too", async () => {
    await open();
    mine([], `Password: ${PASS}`);
    await until(() => expect(held()?.found).toEqual([{ block: null, text: PASS }]));
    mine(["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END PRIVATE KEY-----"].map(insert), "Plan");
    await until(() => expect(held()?.found.map((one) => one.block)).toEqual(["b4", "b5", "b6"]));
  });

  it("waits for a secret that this server holds, which has no look of its own", async () => {
    const remove = addHeldSecretScrubber((text) => text.replaceAll("bluebird", "[hidden]"));
    try {
      await open();
      // Beside the server, the check doesn't know this secret.
      run = runSecretCheck;
      mine([set("b1", "The word is blue**bird**.")]);
      await until(() => expect(held()?.found).toEqual([{ block: "b1", text: expect.stringContaining("bird") }]));
    } finally { remove(); }
  });

  it("waits while it can't be checked, and goes out by itself when it can", async () => {
    const session = await open();
    run = async () => { throw new Error("no memory"); };
    mine([set("b2", "harmless")]);
    await until(() => expect(held()).toEqual({ found: [], more: 0, failed: true }));
    expect(await write(session, [set("b1", "g")])).toBe("on_hold");
    run = here;
    await shown();
    expect([held(), logs]).toEqual([undefined, ["document guests: a version could not be checked (no memory)"]]);
  });

  it("goes out as it was checked, when the document changes meanwhile", async () => {
    await open();
    await settle();
    let first = true;
    run = async (input) => {
      if (first) { first = false; mine([set("b3", `password: ${PASS}`)]); }
      return here(input);
    };
    mine([set("b2", "checked")]);
    await until(() => expect(heldTexts()).toEqual([PASS]));
    expect(latest()!.blocks.map((block) => block.text)).toEqual(["a", "checked", "c"]);
  });

  it("is not sent when editing stops during the check", async () => {
    await open();
    run = async (input) => { guests.stop(id); return here(input); };
    mine([set("b2", "late")]);
    await until(() => expect(guests.status(id)).toBeNull());
    await settle();
    expect(service.raw.join()).not.toContain("late");
  });
});

describe("checks that take their time", () => {
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it("run one at a time for a document, and what changed during one goes out after it without another change", async () => {
    await open();
    await settle();
    let running = 0, most = 0;
    run = async (input) => {
      most = Math.max(most, ++running);
      await wait(120);
      running--;
      return here(input);
    };
    mine([set("b1", "one")]);
    await until(() => expect(running).toBe(1));
    mine([set("b2", "two")]);
    mine([set("b3", "three")]);
    await shown();
    expect([most, latest()!.blocks.map((block) => block.text)]).toEqual([1, ["one", "two", "three"]]);
  });

  it("send nothing and hold nothing once the server shuts down", async () => {
    await open();
    await settle();
    let done = () => {};
    run = async (input) => { await new Promise<void>((resolve) => { done = resolve; }); return here(input); };
    const starting = store.create({ threadId: "t1", title: "Other", creator: ADA })!.id;
    mine([set("b1", `password: ${PASS}`)]);
    await until(() => expect(checks).toBe(2));
    const finish = done, second = guests.start(starting, { seq: 0, may: () => true });
    shut();
    finish();
    done();
    expect(await second).toEqual({ ok: false, code: "cancelled" });
    await settle();
    expect([told, logs, service.raw.join().includes(PASS)]).toEqual([[], [], false]);
    boot();
  });
});

describe("what is named and allowed", () => {
  it("is 50 texts at most, with the number of the others", async () => {
    mine([{ op: "insert", block: { type: "table", rows: [["Password"], ...Array.from({ length: 53 }, (_, row) => [`bird${row}x`])] } }]);
    const answer = await begin();
    expect(answer).toMatchObject({ code: "secrets", more: 3 });
    expect(answer.ok || answer.code !== "secrets" ? 0 : answer.found.length).toBe(50);
  });

  it("stays held when the permission can't be saved", async () => {
    await open();
    mine([set("b2", `password: ${PASS}`)]);
    await until(() => expect(heldTexts()).toEqual([PASS]));
    await settle();
    const file = join(dir, GUEST_SESSIONS_FILE);
    rmSync(file);
    mkdirSync(join(file, "in the way"), { recursive: true });
    expect(() => guests.allow(id, [PASS])).toThrow();
    rmSync(file, { recursive: true });
    mine([set("b3", "more")]);
    await settle();
    expect([heldTexts(), service.raw.join().includes(PASS)]).toEqual([[PASS], false]);
  });
});

describe("a bot", () => {
  it("can't change the document from the start of editing until it stops, also over a restart", async () => {
    const change = () => store.write(id, { author: { kind: "bot", id: "mira" }, base: seq(), ops: [set("b1", "bot's")] });
    await open();
    expect(change()).toMatchObject({ ok: false, refused: [{ code: "guests_editing" }] });
    shut();
    boot();
    expect(change()).toMatchObject({ ok: false, refused: [{ code: "guests_editing" }] });
    guests.stop(id);
    expect(change()).toMatchObject({ ok: true });
  });
});

describe("what a guest wrote", () => {
  it("never holds a version and is never checked, whatever it is", async () => {
    const session = await open();
    checks = 0;
    expect(await write(session, [set("b1", `password: ${PASS}`)])).toBe(seq());
    await shown();
    // Putting the owner's words back is a guest's change too, also when its version can go out at once.
    await settle();
    expect(await write(session, [set("b1", "a")])).toBe(seq());
    await shown();
    expect([checks, held()]).toEqual([0, undefined]);
  });

  it("does not make the owner's words around it look like a secret, however old it is", async () => {
    const session = await open();
    expect(await write(session, [{ op: "insert", after: null, block: { type: "paragraph", text: "-----BEGIN PRIVATE KEY-----" } }, insert("password: marigold77"), insert("password: 77sunrise")])).toBe(seq());
    await shown();
    mine([set("b2", "lunch at noon")]);
    await shown();
    mine([set("b3", "The room is marigold77sunrise today")]);
    await shown();
    expect(told).toEqual([]);
    mine([set(latest()!.blocks[0]!.id, "password: hunter3abc")]);
    await until(() => expect(heldTexts()).toEqual(["hunter3abc"]));
  });

  it("leaves the owner's private key a key, also when a guest moves its first line, and after a restart", async () => {
    const [first, last] = ["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"], body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", next = "MIIEvgIBADANBgkqhkiG9w0BAQEFAAZZ";
    mine([first, body, last].map(insert));
    expect(await begin({ allow: [first, body, last] })).toEqual({ ok: true });
    await shown();
    const session = service.of("open").at(-1)!.session;
    expect(await write(session, [{ op: "move", id: "b4", after: null }])).toBe(seq());
    await shown();
    expect(await write(session, [{ op: "move", id: "b4", after: "b3" }])).toBe(seq());
    await shown();
    mine([set("b5", next)]);
    await until(() => expect(heldTexts()).toEqual([next]));
    shut();
    boot();
    await until(() => expect(heldTexts()).toEqual([next]));
    expect(service.raw.join()).not.toContain(next);
  });

  it("leaves a key that the owner added while guests edit a key too, and in the next session", async () => {
    const key = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END PRIVATE KEY-----"];
    let session = await open();
    mine(key.map(insert));
    await until(() => expect(heldTexts()).toEqual(key));
    guests.allow(id, key);
    await shown();
    const move = async () => {
      expect(await write(session, [{ op: "move", id: "b4", after: null }])).toBe(seq());
      await shown();
      expect(await write(session, [{ op: "move", id: "b4", after: "b3" }])).toBe(seq());
      await shown();
    };
    await move();
    mine([set("b5", "MIIEvgIBADANBgkqhkiG9w0BAQEFAAZZ")]);
    await until(() => expect(heldTexts()).toEqual(["MIIEvgIBADANBgkqhkiG9w0BAQEFAAZZ"]));
    mine([set("b5", key[1]!)]);
    await shown();
    await move();
    guests.stop(id);
    await until(() => expect(guests.status(id)).toBeNull());
    expect(await begin({ allow: key })).toEqual({ ok: true });
    await shown();
    session = service.of("open").at(-1)!.session;
    mine([set("b5", "MIIEvgIBADANBgkqhkiG9w0BAQEFAAXX")]);
    await until(() => expect(heldTexts()).toEqual(["MIIEvgIBADANBgkqhkiG9w0BAQEFAAXX"]));
  });

  it("is no finding in the owner's change either, also when both go out in one version", async () => {
    const session = await open();
    let wrote = false;
    run = async (input) => {
      // The owner's first change is being checked while the guest writes and the owner changes that same block.
      if (!wrote) { wrote = true; await write(session, [set("b1", `password: ${PASS}`)]); mine([set("b1", `The password: ${PASS} is a guess`)]); }
      return here(input);
    };
    mine([set("b3", "first")]);
    await until(() => expect(latest()!.blocks[0]!.text).toContain("is a guess"));
    mine([set("b2", `password: ${PASS}`)]);
    await shown();
    expect(told).toEqual([]);
  });

  it("does not tell whether a guess is right: words of the owner's that no guest saw wait for no guess", async () => {
    for (const guess of [PASS, OTHER]) {
      const session = await open();
      told = [];
      let wrote = false;
      run = async (input) => {
        if (!wrote) { wrote = true; await write(session, [set("b1", `password=${guess}`)]); }
        return here(input);
      };
      mine([set("b2", `My dog is ${PASS} by name`)]);
      await shown();
      mine([set("b2", `My good dog is ${PASS} by name`)]);
      await shown();
      expect(told, guess).toEqual([]);
      run = here;
      guests.stop(id);
      mine([set("b1", "a"), set("b2", "b")]);
    }
  });
});

describe("the check", () => {
  const block = (text: string, name = "b1") => ({ id: name, type: "paragraph" as const, text, seq: 1, by: ADA });

  it("runs beside the server, and ends when it takes too long", async () => {
    const input = { title: "Plan", blocks: [block(`password: ${PASS}`)], where: ["b1"], known: { title: "", blocks: [] } };
    expect((await runSecretCheck(input)).found).toEqual([{ block: "b1", text: PASS }]);
    await expect(runSecretCheck(input, { ms: 1 })).rejects.toThrow("too long");
    expect((await runSecretCheck({ ...input, known: { title: "", blocks: [block(`x ${PASS}.`)] } })).found).toEqual([]);
  }, 30_000);

  it("runs one at a time, and refuses more than 12", async () => {
    const input = { title: "Plan", blocks: [], where: [], known: { title: "", blocks: [] } }, order: number[] = [];
    const all = await Promise.allSettled(Array.from({ length: 14 }, (_, index) => runSecretCheck(input).then(() => order.push(index))));
    expect(all.map((one) => one.status)).toEqual([...Array(12).fill("fulfilled"), "rejected", "rejected"]);
    expect(order).toEqual(Array.from({ length: 12 }, (_, index) => index));
  }, 60_000);

  // Each of these took 8 to 15 seconds or stopped the server for 4 when every hit in what guests wrote was tried.
  it("ends in time whatever guests wrote", async () => {
    const fill = (text: string) => Array.from({ length: 40 }, (_, index) => block(`${index} ${text}`, `g${index}`));
    const table = (name: string, cells: string[]) => ({ id: name, type: "table" as const, rows: [["Password"], ...cells.map((cell) => [cell])], seq: 1, by: ADA });
    const as = Array.from({ length: 320 }, (_, index) => "a".repeat(index + 1)), digits = Array.from({ length: 3_900 }, (_, index) => `x${100_000 + index}`);
    const quick = async (know: ReturnType<typeof fill>, mineNow: ReturnType<typeof table>) => {
      const from = performance.now();
      const found = await newSecrets({ title: "", blocks: know }, { title: "", blocks: [mineNow] }, [mineNow.id]);
      expect(performance.now() - from).toBeLessThan(12_000);
      return found.map((one) => one.text);
    };
    expect(await quick([...fill("a".repeat(19_900)), table("t", as) as never], table("t", ["blue bird", ...as]))).toEqual(["blue bird"]);
    expect(await quick(fill("a-".repeat(9_900)), table("t", ["blue bird"]))).toEqual(["blue bird"]);
    expect((await quick(fill("x1 ".repeat(6_600)), table("t", digits))).length).toBe(digits.length);
  }, 60_000);

  it("counts a text as not known when that takes too long to tell", () => {
    const all = "x1 ".repeat(1_000);
    expect([shownIn(all)("x1 x1"), shownIn(all, 1)("x1 x1")]).toEqual([true, false]);
    expect([shownIn("- !? -")("!?"), shownIn("a b")("b a"), shownIn("see (blue bird).")("blue bird"), shownIn("blue birds")("blue bird")]).toEqual([true, false, true, false]);
  });

  it("knows what guests see in the title, and in formatted text", () => {
    const found = (known: { title: string; blocks: ReturnType<typeof block>[] }) => checkSecrets({ title: "", blocks: [block("password: catapult9")], where: ["b1"], known }).found.length;
    expect([found({ title: "Plan", blocks: [] }), found({ title: "On catapult9", blocks: [] }), found({ title: "", blocks: [block("cata**pult9**")] })]).toEqual([1, 0, 0]);
  });

  it("counts a text as known only where it stands alone, and reads what guests get as it was typed", () => {
    const found = (text: string, known: string) => checkSecrets({ title: "", blocks: [block(text)], where: ["b1"], known: { title: "", blocks: [block(known)] } }).found.map((one) => one.text);
    expect(found("password: catapult9", "the catapult95 model")).toEqual(["catapult9"]);
    expect(found("password: catapult9", "catapult9, he said")).toEqual([]);
    const code = { ...block("x"), type: "code" as const, language: `sk-ant-api03-${"a1B2".repeat(10)}` };
    expect(checkSecrets({ title: "", blocks: [code], where: ["b1"], known: { title: "", blocks: [] } }).found).toEqual([{ block: "b1", text: code.language }]);
  });
});
