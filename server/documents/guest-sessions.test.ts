import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { DOCUMENT_LIMITS as L, type DocumentAuthor } from "../../shared/document.ts";
import { GUEST_EDITING } from "../../shared/document-guests.ts";
import { syncFolder, writeFileDurably } from "../atomic.ts";
import { newEstateCredential } from "../pages/estate-service.ts";
import { startFakeGuestService, type FakeGuestService } from "../testing/fake-guest-service.ts";
import { createGuestChannel, newGuestCredential } from "./guest-channel.ts";
import { createGuestSessions, GUEST_SESSIONS_FILE, placeOfFile, type GuestSessions } from "./guest-sessions.ts";
import { checkSecrets } from "./secret-check.ts";
import { openDocumentStore, type DocumentStore } from "./store.ts";

let diskTellsTime = true;
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const statSync = (path: string, options?: object) => {
    const stat = real.statSync(path, options) as unknown as import("node:fs").BigIntStats;
    if (!diskTellsTime && path.endsWith("documents.db")) stat.birthtimeNs = 0n;
    return stat;
  };
  return { ...real, statSync };
});
vi.mock("../atomic.ts", async (original) => {
  const real = await original<typeof import("../atomic.ts")>();
  return { ...real, writeFileDurably: vi.fn(real.writeFileDurably), syncFolder: vi.fn(real.syncFolder) };
});

const ADA: DocumentAuthor = { kind: "person", id: "ada@example.com" };
/** Long, so that no random credential or key in the messages holds it by chance. */
const THREAD = "owner-thread";
const TAB = "tab-of-one-page";
const OTHER = { tab: "tab-of-another", writeId: "tab-of-another_1" };
const credential = newGuestCredential();

let root: string, dir: string, id: string;
let service: FakeGuestService;
let stops: Array<() => void> = [];
let logs: string[], ended: string[];
let store: DocumentStore, guests: GuestSessions;
let count = 0;

/** A server on the data folder `at`, as one start of it. */
function boot(at: string, more: Partial<Parameters<typeof createGuestSessions>[0]> = {}) {
  let sessions: GuestSessions | undefined;
  const opened = openDocumentStore(at, { guestsWrite: true, onChanged: (changed) => sessions?.changed(changed) });
  sessions = createGuestSessions({
    dataDir: at, store: opened, on: true, check: async (input) => checkSecrets(input), versionMs: 40, againMs: 40, log: (line) => logs.push(line), ended: (one) => ended.push(one),
    channel: { origin: service.origin, credential: () => credential, retryMs: 10, retryMaxMs: 40 }, ...more,
  });
  let down = false;
  const stop = () => { if (!down) { down = true; sessions.close(); opened.close(); } };
  stops.push(stop);
  return { store: opened, guests: sessions, stop };
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "guest-sessions-"));
  dir = join(root, "data");
  logs = [];
  ended = [];
  service = await startFakeGuestService(credential);
  ({ store, guests } = boot(dir));
  id = store.create({ threadId: THREAD, title: "Plan", creator: ADA })!.id;
  mine([insert("a"), insert("b"), insert("c")]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  diskTellsTime = true;
  const real = await vi.importActual<typeof import("../atomic.ts")>("../atomic.ts");
  vi.mocked(writeFileDurably).mockImplementation(real.writeFileDurably);
  vi.mocked(syncFolder).mockImplementation(real.syncFolder);
  for (const stop of stops) stop();
  stops = [];
  await service.stop();
  rmSync(root, { recursive: true, force: true });
});

const insert = (text: string) => ({ op: "insert", block: { type: "paragraph", text } });
const set = (block: string, text: string) => ({ op: "update", id: block, set: { text } });
const mine = (ops: unknown[], from = store) => from.write(id, { author: ADA, base: from.get(id)!.seq, ops, pictureOk: () => true });
/** Turns editing on, for the document as it is now. */
const begin = (one = id) => guests.start(one, { seq: store.summary(one)?.seq ?? 0, may: () => true });
const texts = (from = store) => from.get(id)!.blocks.map((block) => block.text);
/** The sessions that the service was told to close. A server says it again until the service confirms, so on a busy machine more than once. */
const closes = () => [...new Set(service.of("close").map((one) => JSON.stringify(one)))].map((one) => JSON.parse(one) as unknown);
const latest = () => service.of("version").at(-1);
const until = <T>(check: () => T) => vi.waitFor(check, { timeout: 5_000, interval: 5 });
const savedSeq = () => JSON.parse(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).sessions[0].seq as number;
/** Turns editing on and waits for the first version. The id of the session. */
async function open(): Promise<string> {
  const before = service.of("version").length;
  expect(await begin()).toEqual({ ok: true });
  await until(() => expect(service.of("version").length).toBeGreaterThan(before));
  return service.of("open").at(-1)!.session;
}
const writing = (session: string, ops: unknown, more: object = {}) => ({ type: "write", session, writeId: `${TAB}_${++count}`, editor: "guest-1", tab: TAB, base: latest()!.seq, ops, ...more });
/** Sends a guest's write and waits for its answer: the change it became, or the code of the refusal. */
async function write(session: string, ops: unknown, more: object = {}): Promise<number | string> {
  const message = writing(session, ops, more), before = service.of("result").length;
  service.send(message);
  await until(() => expect(service.of("result").length).toBeGreaterThan(before));
  const { writeId, ...answer } = service.of("result").at(-1)!;
  expect(writeId).toBe(message.writeId);
  return "seq" in answer ? answer.seq : answer.code;
}

describe("the messages between a server and the service", () => {
  it("open a session and show the document, and nothing else of the server", async () => {
    mine([{ op: "insert", block: { type: "image", attachment: "holiday.png", text: "The beach", width: 50 } }, { op: "insert", block: { type: "todo", text: "x", checked: true } }]);
    const session = await open();
    const seq = store.get(id)!.seq;
    expect(service.got).toEqual([
      { type: "open", session, document: expect.stringMatching(/^[0-9a-f]{32}$/) },
      { type: "version", session, seq, title: "Plan", blocks: [
        { id: "b1", type: "paragraph", text: "a" }, { id: "b2", type: "paragraph", text: "b" }, { id: "b3", type: "paragraph", text: "c" },
        { id: "b4", type: "image", text: "The beach" }, { id: "b5", type: "todo", text: "x", checked: true },
      ] },
    ]);
    await write(session, [set("b1", "g")]);
    await write(session, [set("nope", "g")]);
    guests.stop(id);
    await until(() => expect(closes()).toEqual([{ type: "close", session }]));
    const all = service.raw.join("\n") + JSON.stringify(service.dials);
    for (const secret of ["ada@", "holiday", THREAD, id, "guest-1", "threadId", "createdBy", root]) expect(all, secret).not.toContain(secret);
    expect(service.got.map((one) => Object.keys(one).sort().join())).toEqual(expect.arrayContaining(["document,session,type", "blocks,seq,session,title,type", "seq,session,type,writeId", "code,session,type,writeId", "session,type"]));
  });

  it("take a guest's write, and answer it with the change it became or a short code", async () => {
    const session = await open(), base = latest()!.seq;
    expect(await write(session, [set("b1", "g"), insert("new")])).toBe(base + 1);
    await until(() => expect(latest()).toMatchObject({ seq: base + 1 }));
    expect(latest()!.blocks.map((block) => block.text)).toEqual(["g", "b", "c", "new"]);
    expect(store.get(id)!.blocks[0]!.by).toEqual({ kind: "guest", id: "guest-1" });
    expect(await write(session, [set("b1", "h")], { ...OTHER, base })).toBe("document_changed");
    expect(await write(session, [insert("![x](https://example.com/x.png)")])).toBe("guest_picture");
    expect(await write(session, "no ops")).toBe("bad_op");
    expect(await write(session, [insert("x".repeat(L.guestBytes))])).toBe("too_big");
    for (const writeId of [`${TAB}-of-another_1`, `${TAB.replace("tab", "bat")}_1`, `${TAB}_01`]) expect(await write(session, [insert("x")], { writeId })).toBe("bad_op");
    expect(await write("0".repeat(32), [insert("x")])).toBe("guest_closed");
    expect(texts()).toEqual(["g", "b", "c", "new"]);
  });

  it("ask for a write again when no version went out since the restart, also one that landed before it", async () => {
    const session = await open(), landed = writing(session, [insert("once")]);
    service.send(landed);
    await until(() => expect(service.of("result")).toHaveLength(1));
    mine([set("b1", "mine")]);
    stops.shift()!();
    ({ store, guests } = boot(dir));
    const broken = vi.spyOn(store, "get").mockImplementation(() => { throw new Error("not yet"); });
    await until(() => expect(service.of("open")).toHaveLength(2));
    expect(await write(session, [set("b1", "g")], { base: 3 })).toBe("not_ready");
    service.send(landed);
    await until(() => expect(service.of("result").at(-1)).toMatchObject({ writeId: landed.writeId, code: "not_ready" }));
    broken.mockRestore();
    await until(() => expect(latest()!.seq).toBe(3));
    service.send(landed);
    await until(() => expect(service.of("result").at(-1)).toMatchObject({ writeId: landed.writeId, seq: 2 }));
    expect(texts()).toEqual(["mine", "b", "c", "once"]);
  });

  it("refuse a page that names a change it was not sent", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { versionMs: 60_000 })));
    const session = await open(), base = latest()!.seq;
    mine([set("b1", "mine")]);
    expect(await write(session, [set("b1", "g")], { base: base + 1 })).toBe("bad_seq");
    expect(await write(session, [set("b1", "g")], { base })).toBe("document_changed");
    expect(texts()[0]).toBe("mine");
  });

  it("send at most one version in each stretch of time, and the newest", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { versionMs: 300 })));
    await open();
    const first = Date.now();
    for (let i = 0; i < 20; i += 1) mine([set("b1", `${i}`)]);
    expect(service.of("version")).toHaveLength(1);
    await until(() => expect(latest()!.blocks[0]!.text).toBe("19"));
    expect(Date.now() - first).toBeGreaterThan(200);
    expect(service.of("version")).toHaveLength(2);
  });

  it("say how many people edit now, at most as many as can", async () => {
    const session = await open();
    service.send({ type: "editors", session, count: 3 });
    await until(() => expect(guests.status(id)).toEqual({ state: "open", connected: true, editors: 3 }));
    service.send({ type: "editors", session, count: 1_000_000 });
    await until(() => expect(guests.status(id)!.editors).toBe(L.guestEditors));
    service.refuse(true);
    service.drop();
    await until(() => expect(guests.status(id)).toEqual({ state: "open", connected: false, editors: 0 }));
  });

  it("are left out when they are none of these, and the ones after them still count", async () => {
    const session = await open(), good = writing(session, [set("b1", "x")]);
    for (const bad of ["", "{", "null", "[]", Buffer.from(JSON.stringify(good)), { ...good, email: "g@example.com" }, { ...good, editor: "a b" }, { ...good, tab: "x" }, { ...good, type: "open" }, { type: "editors", session, count: -1 }, { type: "closed" }]) service.send(bad);
    expect(await write(session, [set("b2", "good")])).toBe(2);
    expect([texts(), service.of("result")]).toEqual([["a", "good", "c"], [expect.anything()]]);
    expect(logs).toEqual(["document guests: the service sent a message that this version cannot read"]);
  });

  it("show the document at once when they open, while the connection still sends", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { versionMs: 60_000 })));
    vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockImplementation(function (this: WebSocket) { return service.got.length === 0 && this.readyState === WebSocket.OPEN ? opened++ : 0; });
    let opened = 0;
    await open();
    expect(service.got.map((one) => one.type)).toEqual(["open", "version"]);
  });

  it("show every open document at once after a restart, also one that changed before the connection was up", async () => {
    const other = store.create({ threadId: THREAD, title: "Other", creator: ADA })!.id;
    await open();
    await begin(other);
    await until(() => expect(service.of("version")).toHaveLength(2));
    stops.shift()!();
    ({ store, guests } = boot(dir, { versionMs: 60_000 }));
    mine([set("b1", "changed first")]);
    let sent = 0;
    const real = WebSocket.prototype.send;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...input: unknown[]) { sent += 1; return Reflect.apply(real, this, input); });
    vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockImplementation(() => sent);
    await until(() => expect(service.of("version")).toHaveLength(4));
    expect(service.of("version")[2]!.blocks[0]!.text).toBe("changed first");
  });

  it("wait while the connection still sends an earlier version, and count the change meanwhile", async () => {
    await open();
    const waiting = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockReturnValue(1);
    mine([set("b1", "next")]);
    await until(() => expect(savedSeq()).toBe(2));
    await new Promise((done) => setTimeout(done, 120));
    expect(service.of("version")).toHaveLength(1);
    waiting.mockRestore();
    await until(() => expect(latest()!.blocks[0]!.text).toBe("next"));
  });

  it("hold a version back until how new it is could be saved", async () => {
    await open();
    let fails = true;
    const { writeFileDurably: real } = await vi.importActual<typeof import("../atomic.ts")>("../atomic.ts");
    vi.mocked(writeFileDurably).mockImplementation((...input) => { if (fails) throw new Error("disk is full"); real(...input); });
    mine([set("b1", "next")]);
    await new Promise((done) => setTimeout(done, 150));
    expect([service.of("version").length, savedSeq(), logs]).toEqual([1, 1, ["document guests: a version could not be sent (disk is full)"]]);
    fails = false;
    await until(() => expect(latest()!.blocks[0]!.text).toBe("next"));
    expect(savedSeq()).toBe(2);
  });

  it("show the document again after a reconnect, also when nothing changed", async () => {
    await open();
    service.drop();
    await until(() => expect(service.got.map((one) => one.type)).toEqual(["open", "version", "open", "version"]));
    expect(service.of("version")[1]).toEqual(service.of("version")[0]);
  });

  it("try a version again when it could not be read, and never fail the change that it shows", async () => {
    await open();
    const get = store.get.bind(store), broken = vi.spyOn(store, "get").mockImplementation(() => { throw new Error("disk I/O error"); });
    const saved = store.write(id, { author: ADA, base: 1, ops: [set("b1", "mine")] });
    expect(saved).toMatchObject({ ok: true });
    await until(() => expect(logs.join()).toContain("could not be sent"));
    broken.mockImplementation(get);
    await until(() => expect(latest()!.blocks[0]!.text).toBe("mine"));
  });

  it("go on when the clock of the computer is set back", async () => {
    await open();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    mine([set("b1", "later")]);
    await until(() => expect(latest()!.blocks[0]!.text).toBe("later"));
  });

  it("end the connection when the service sends too much at once, or takes answers without reading them", async () => {
    await open();
    service.send("x".repeat(L.guestBytes * 4 + 1));
    // The version after it also looks at what waits to be sent.
    await until(() => expect([service.of("open").length, service.of("version").length]).toEqual([2, 2]));
    vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockReturnValueOnce(40 * 1024 * 1024);
    service.send(writing("0".repeat(32), [set("b1", "x")]));
    await until(() => expect(service.of("open")).toHaveLength(3));
    expect(service.of("result")).toEqual([]);
  });

  it("answer a write that the store could not save, and the next one", async () => {
    const session = await open();
    vi.spyOn(store, "guestWrite").mockImplementationOnce(() => { throw new Error("disk is full"); });
    expect(await write(session, [set("b1", "x")])).toBe("failed");
    expect(await write(session, [set("b1", "x")])).toBe(2);
  });
});

describe("a write that comes again", () => {
  it("counts once and gets the same answer, also when the connection was lost before the answer", async () => {
    const session = await open(), message = writing(session, [insert("once")]);
    const guestWrite = store.guestWrite.bind(store);
    vi.spyOn(store, "guestWrite").mockImplementationOnce((...input) => {
      const outcome = guestWrite(...input);
      service.drop();
      return outcome;
    });
    service.send(message);
    await until(() => expect(service.dials).toHaveLength(2));
    await until(() => expect(service.isConnected()).toBe(true));
    const answered = service.of("result").length;
    service.send(message);
    await until(() => expect(service.of("result").length).toBeGreaterThan(answered));
    expect(service.of("result").at(-1)).toEqual({ type: "result", session, writeId: message.writeId, seq: 2 });
    expect(texts()).toEqual(["a", "b", "c", "once"]);
  });

  it("counts once after the server started again, and one from an ended session is refused", async () => {
    const session = await open(), message = writing(session, [insert("once")]);
    service.send(message);
    await until(() => expect(service.of("result")).toHaveLength(1));
    stops.shift()!();
    await until(() => expect(service.isConnected()).toBe(false));
    ({ store, guests } = boot(dir));
    await until(() => expect(service.of("open")).toHaveLength(2));
    service.send(message);
    await until(() => expect(service.of("result")).toHaveLength(2));
    expect(service.of("result")[1]).toEqual(service.of("result")[0]);
    guests.stop(id);
    await begin();
    service.send(message);
    await until(() => expect(service.of("result").at(-1)).toMatchObject({ code: "guest_closed" }));
    expect(texts()).toEqual(["a", "b", "c", "once"]);
  });
});

describe("two tabs of one guest", () => {
  it("do not write over each other", async () => {
    const session = await open(), base = latest()!.seq;
    expect(await write(session, [set("b1", "first")], { base })).toBe(base + 1);
    expect(await write(session, [set("b1", "second")], { ...OTHER, base })).toBe("document_changed");
    await until(() => expect(latest()!.seq).toBe(base + 1));
    expect(await write(session, [set("b1", "second")], OTHER)).toBe(base + 2);
  });
});

describe("Stop editing", () => {
  it("lets no write land after it, also one that was on its way", async () => {
    const session = await open(), write = store.guestWrite.bind(store), before = texts();
    const landed = vi.spyOn(store, "guestWrite").mockImplementation((...input) => write(...input));
    service.send(writing(session, [set("b1", "late")]));
    guests.stop(id);
    expect(guests.status(id)).toMatchObject({ state: "ending" });
    await until(() => expect(service.of("result")).toEqual([expect.objectContaining({ code: "guest_closed" })]));
    expect([texts(), landed.mock.calls]).toEqual([before, []]);
    expect(write(id, { guest: "guest-1", key: "another-tab-of-one_9", base: 1, ops: [set("b1", "late")] })).toMatchObject({ refused: [{ code: "guest_closed" }] });
    await until(() => expect([guests.status(id), guests.stop(id)]).toEqual([null, false]));
    expect(ended).toEqual([]);
  });

  it("repeats close until the service confirms, over a lost connection and a new start, and shows no version", async () => {
    service.confirm(false);
    const session = await open();
    guests.stop(id);
    mine([set("b1", "private")]);
    await until(() => expect(service.of("close").length).toBeGreaterThan(2));
    service.drop();
    const before = service.of("close").length;
    await until(() => expect(service.of("close").length).toBeGreaterThan(before));
    stops.shift()!();
    ({ store, guests } = boot(dir));
    const later = service.of("close").length;
    await until(() => expect(service.of("close").length).toBeGreaterThan(later));
    expect(guests.status(id)).toMatchObject({ state: "ending" });
    service.confirm(true);
    await until(() => expect(guests.status(id)).toBeNull());
    expect(new Set(service.of("close").map((one) => one.session))).toEqual(new Set([session]));
    expect([service.of("open").length, service.raw.join().includes("private")]).toEqual([1, false]);
    await until(() => expect(service.isConnected()).toBe(false));
    expect(existsSync(join(dir, GUEST_SESSIONS_FILE))).toBe(false);
  });

  it("works while the service cannot be reached, and a new session then has other ids", async () => {
    const session = await open(), { document } = service.of("open")[0]!;
    service.refuse(true);
    service.drop();
    await until(() => expect(guests.status(id)!.connected).toBe(false));
    expect(guests.stop(id)).toBe(true);
    expect(await begin()).toEqual({ ok: true });
    service.refuse(false);
    await until(() => expect(service.of("open")).toHaveLength(2));
    await until(() => expect(service.of("close").map((one) => one.session)).toContain(session));
    const next = service.of("open")[1]!;
    expect([next.session === session, next.document === document, guests.status(id)!.state]).toEqual([false, false, "open"]);
  });

  it("can be asked for again when neither the end nor the removal of the file worked", async () => {
    service.confirm(false);
    ({ store, guests } = (stops.shift()!(), boot(dir, { againMs: 60_000 })));
    await open();
    const full = () => { throw new Error("disk is full"); };
    vi.mocked(writeFileDurably).mockImplementationOnce(full);
    vi.mocked(syncFolder).mockImplementationOnce(full);
    expect(() => guests.stop(id)).toThrow("disk is full");
    expect(store.guestWrite(id, { guest: "guest-1", key: `${TAB}_99`, base: 1, ops: [set("b1", "x")] })).toMatchObject({ ok: false });
    expect([guests.stop(id), guests.stop(id)]).toEqual([true, false]);
    expect(JSON.parse(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).sessions).toEqual([expect.objectContaining({ ending: true })]);
  });

  it("saves the end by itself when it could not at first", async () => {
    service.confirm(false);
    await open();
    const full = () => { throw new Error("disk is full"); };
    vi.mocked(writeFileDurably).mockImplementationOnce(full);
    vi.mocked(syncFolder).mockImplementationOnce(full);
    expect(() => guests.stop(id)).toThrow("disk is full");
    await until(() => expect(JSON.parse(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).sessions).toEqual([expect.objectContaining({ ending: true })]));
  });

  it("is saved at the shutdown when it could not be saved before", async () => {
    service.confirm(false);
    ({ store, guests } = (stops.shift()!(), boot(dir, { againMs: 60_000 })));
    await open();
    const full = () => { throw new Error("disk is full"); };
    vi.mocked(writeFileDurably).mockImplementationOnce(full);
    vi.mocked(syncFolder).mockImplementationOnce(full);
    expect(() => guests.stop(id)).toThrow("disk is full");
    stops.shift()!();
    expect(JSON.parse(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).sessions).toEqual([expect.objectContaining({ ending: true })]);
  });

  it("is not undone by a session that starts at once, and the late end of the old one does not end the new one", async () => {
    service.confirm(false);
    const session = await open();
    guests.stop(id);
    await begin();
    await until(() => expect(service.of("open")).toHaveLength(2));
    service.send({ type: "closed", session });
    await until(() => expect(JSON.parse(readFileSync(join(dir, GUEST_SESSIONS_FILE), "utf8")).sessions).toHaveLength(1));
    const next = service.of("open")[1]!.session;
    await until(() => expect(latest()!.session).toBe(next));
    expect(await write(next, [set("b1", "new session")])).toBe(2);
    expect(ended).toEqual([]);
  });

  it("still holds after a start when the end could not be saved", async () => {
    service.confirm(false);
    await open();
    vi.mocked(writeFileDurably).mockImplementationOnce(() => { throw new Error("disk is full"); });
    guests.stop(id);
    expect(logs).toEqual([expect.stringContaining("could not be saved")]);
    stops.shift()!();
    ({ store, guests } = boot(dir));
    expect([guests.status(id), service.of("open")]).toEqual([null, [expect.anything()]]);
  });
});

describe("a session", () => {
  it("ends when the service says so, and nothing opens it again", async () => {
    const session = await open();
    service.send({ type: "closed", session });
    await until(() => expect(ended).toEqual([id]));
    expect([guests.status(id), existsSync(join(dir, GUEST_SESSIONS_FILE))]).toEqual([null, false]);
    expect(store.guestWrite(id, { guest: "guest-1", key: `${TAB}_1`, base: 1, ops: [set("b1", "x")] })).toMatchObject({ ok: false });
    await until(() => expect(service.isConnected()).toBe(false));
    stops.shift()!();
    ({ store, guests } = boot(dir));
    expect([guests.status(id), service.of("open")]).toEqual([null, [expect.anything()]]);
  });

  it("goes on without the listener of its end when that fails", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { ended: () => { throw new Error("no listener"); } })));
    const session = await open();
    service.send({ type: "closed", session });
    await until(() => expect(logs.join()).toContain("could not be passed on"));
    await open();
    expect(store.remove(id)).toBe(true);
  });

  it("ends with its document, and with the conversation of it", async () => {
    const session = await open();
    store.dropThread(THREAD);
    expect(ended).toEqual([id]);
    await until(() => expect(closes()).toEqual([{ type: "close", session }]));
    await until(() => expect(guests.status(id)).toBeNull());
  });

  it("goes on after a restart of the same server", async () => {
    const session = await open();
    expect(statSync(join(dir, GUEST_SESSIONS_FILE)).mode & 0o077).toBe(process.platform === "win32" ? 0o066 : 0);
    stops.shift()!();
    ({ store, guests } = boot(dir));
    mine([set("b1", "while it was away")]);
    await until(() => expect(latest()!.blocks[0]!.text).toBe("while it was away"));
    expect(service.of("open").map((one) => one.session)).toEqual([session, session]);
    expect(await write(session, [set("b2", "g")])).toBe(3);
  });

  it("starts once for a document, for at most five of them, and for none that is gone", async () => {
    expect([await begin(), await begin()]).toEqual([{ ok: true }, { ok: true }]);
    const others = Array.from({ length: L.guestDocuments }, () => store.create({ threadId: THREAD, title: "", creator: ADA })!.id);
    expect((await Promise.all(others.map((one) => begin(one)))).map((one) => one.ok)).toEqual([true, true, true, true, false]);
    expect(await begin(others[4]!)).toEqual({ ok: false, code: "guest_limit" });
    guests.stop(id);
    expect([await begin(others[4]!), await begin("doc_0000000000000000")]).toEqual([{ ok: true }, { ok: false, code: "document_not_found" }]);
  });

  it("is not on when its start could not be saved", async () => {
    const full = () => { throw new Error("disk is full"); };
    vi.spyOn(store, "startGuests").mockImplementationOnce(full);
    await expect(begin()).rejects.toThrow("disk is full");
    vi.mocked(writeFileDurably).mockImplementationOnce(full);
    await expect(begin()).rejects.toThrow("disk is full");
    expect([guests.status(id), existsSync(join(dir, GUEST_SESSIONS_FILE))]).toEqual([null, false]);
    expect(store.guestWrite(id, { guest: "guest-1", key: `${TAB}_1`, base: 1, ops: [set("b1", "x")] })).toMatchObject({ refused: [{ code: "guest_closed" }] });
  });
});

describe("a server that is a copy", () => {
  const closedOn = async (at: string) => {
    const other = boot(at);
    expect(other.guests.status(id)?.state ?? "none").not.toBe("open");
    expect(other.store.guestWrite(id, { guest: "guest-1", key: `${TAB}_99`, base: 1, ops: [set("b1", "x")] })).toMatchObject({ refused: [{ code: "guest_closed" }] });
    other.stop();
    const again = boot(at);
    expect(again.guests.status(id)?.state ?? "none").not.toBe("open");
    return again;
  };

  it("starts with editing off, also with the file of the open sessions beside it", async () => {
    const session = await open();
    stops.shift()!();
    const copy = join(root, "copy");
    cpSync(dir, copy, { recursive: true, preserveTimestamps: true });
    service.confirm(false);
    await closedOn(copy);
    expect(service.of("open").map((one) => one.session)).toEqual([session]);
  });

  it("starts with editing off after a restore, which puts an older documents.db in place and leaves the file", async () => {
    const session = await open();
    stops.shift()!();
    const older = join(root, "older.db");
    cpSync(join(dir, "documents.db"), older, { preserveTimestamps: true });
    renameSync(older, join(dir, "documents.db"));
    for (const side of ["documents.db-wal", "documents.db-shm"]) rmSync(join(dir, side), { force: true });
    await closedOn(dir);
    await until(() => expect(service.of("close").map((one) => one.session)).toContain(session));
    expect(service.of("open")).toHaveLength(1);
  });

  it("starts with editing off after a backup was written over the same file, also of a change that no guest was sent", async () => {
    await open();
    stops.shift()!();
    const backup = join(root, "backup.db"), live = join(dir, "documents.db");
    cpSync(live, backup);
    ({ store, guests } = boot(dir, { versionMs: 10 }));
    service.refuse(true);
    service.drop();
    await until(() => expect(guests.status(id)!.connected).toBe(false));
    mine([set("b1", "after the backup")]);
    await until(() => expect(savedSeq()).toBe(2));
    stops.shift()!();
    const { ino } = statSync(live);
    writeFileSync(live, readFileSync(backup));
    expect(statSync(live).ino).toBe(ino);
    await closedOn(dir);
  });

  it("starts with editing off after a backup was written over the file, also when the last change came just before the shutdown", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { versionMs: 60_000 })));
    await open();
    stops.shift()!();
    const backup = readFileSync(join(dir, "documents.db"));
    ({ store, guests } = boot(dir, { versionMs: 60_000 }));
    mine([set("b1", "one")]);
    mine([set("b1", "two")]);
    expect(savedSeq()).toBe(2);
    stops.shift()!();
    expect(savedSeq()).toBe(3);
    writeFileSync(join(dir, "documents.db"), backup);
    await closedOn(dir);
  });

  it("starts with editing off on a disk that does not say when a file was made", async () => {
    diskTellsTime = false;
    await open();
    stops.shift()!();
    await closedOn(dir);
  });

  it("tells one file from another by both its number and its time, and nothing on a disk without the time", () => {
    const of = (ino: bigint, birthtimeNs: bigint) => placeOfFile({ ino, birthtimeNs });
    expect(new Set([of(1n, 5n), of(2n, 5n), of(1n, 6n)]).size).toBe(3);
    expect(of(1n, 0n)).toBeNull();
  });

  it("starts, with editing off, when this version does not let guests write", async () => {
    await open();
    stops.shift()!();
    const closed = openDocumentStore(dir, { guestsWrite: false });
    const sessions = createGuestSessions({ dataDir: dir, store: closed, on: true, log: () => {}, channel: { origin: service.origin, credential: () => null } });
    stops.push(() => { sessions.close(); closed.close(); });
    expect(sessions.status(id)).toMatchObject({ state: "ending" });
  });

  it("starts with editing off when the file cannot be read or does not say where it is from", async () => {
    await open();
    stops.shift()!();
    const file = join(dir, GUEST_SESSIONS_FILE), saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, place: null }));
    (await closedOn(dir)).stop();
    writeFileSync(file, "{");
    await closedOn(dir);
    expect(logs).toContain("document guests: the open sessions could not be read, so none of them opens");
  });
});

describe("the channel", () => {
  it("stays off: nothing starts, and nothing is dialed", async () => {
    expect(GUEST_EDITING).toBe(false);
    await open();
    stops.shift()!();
    const dials = service.dials.length;
    const off = boot(dir, { on: undefined });
    expect([await off.guests.start(id, { seq: 1, may: () => true }), off.guests.status(id)]).toEqual([{ ok: false, code: "unavailable" }, null]);
    await new Promise((done) => setTimeout(done, 100));
    expect(service.dials).toHaveLength(dials);
  });

  it("is open only while there is a session", async () => {
    await new Promise((done) => setTimeout(done, 50));
    expect(service.dials).toEqual([]);
    await open();
    guests.stop(id);
    await until(() => expect(service.isConnected()).toBe(false));
  });

  it("has a credential of its own: no other kind is ever sent", async () => {
    stops.shift()!();
    let held: string | null = newEstateCredential();
    ({ store, guests } = boot(dir, { channel: { origin: service.origin, credential: () => held, retryMs: 5, retryMaxMs: 10 } }));
    await begin();
    await new Promise((done) => setTimeout(done, 80));
    held = null;
    await new Promise((done) => setTimeout(done, 40));
    expect(service.dials).toEqual([]);
    held = credential;
    await until(() => expect(service.of("open")).toHaveLength(1));
    expect(service.dials.map((headers) => headers.authorization)).toEqual([`Bearer ${credential}`]);
  });

  it("listens to one connection only when it is stopped and started at once", async () => {
    const got: string[] = [];
    const channel = createGuestChannel({ origin: service.origin, credential: () => credential, connected: () => got.push("up"), disconnected: () => got.push("down"), message: (one) => got.push(one.type), retryMs: 5 });
    stops.push(() => channel.stop());
    channel.start();
    channel.stop();
    channel.start();
    await until(() => expect(got).toEqual(["up"]));
    channel.stop();
    service.send({ type: "closed", session: "0".repeat(32) });
    channel.start();
    await until(() => expect(got).toEqual(["up", "up"]));
    await new Promise((done) => setTimeout(done, 60));
    expect(got).toEqual(["up", "up"]);
  });

  it("goes to https only, or to a stand-in on this machine", () => {
    const at = (origin: string) => () => createGuestChannel({ origin, credential: () => null, connected() {}, disconnected() {}, message() {} });
    for (const origin of ["http://example.com", "http://127.0.0.1.example.com", "ftp://example.com"]) expect(at(origin), origin).toThrow("https");
    for (const origin of ["https://example.com", "http://127.0.0.1:1", "http://[::1]:1"]) expect(at(origin), origin).not.toThrow();
  });

  it("says once that the credential can't be read, and nothing of why", async () => {
    stops.shift()!();
    let fails = true;
    ({ store, guests } = boot(dir, { channel: { origin: service.origin, credential: () => { if (fails) throw new Error(`Unexpected token in ${credential}`); return credential; }, retryMs: 5, retryMaxMs: 10 } }));
    await begin();
    await new Promise((done) => setTimeout(done, 80));
    fails = false;
    await until(() => expect(service.of("open")).toHaveLength(1));
    expect(logs).toEqual(["document guests: the credential for the service could not be read"]);
  });

  it("says once for each outage that there is no connection", async () => {
    const beat = { origin: service.origin, credential: () => credential, retryMs: 5, retryMaxMs: 10, heartbeatMs: 20 };
    ({ store, guests } = (stops.shift()!(), boot(dir, { channel: beat })));
    await open();
    const line = (why: string) => `document guests: no connection to the service (${why}), trying again`;
    const answered = async () => { const before = service.pings(); await until(() => expect(service.pings()).toBeGreaterThan(before + 1)); };
    await answered();
    service.refuse(true);
    const dials = service.dials.length;
    service.drop();
    await until(() => expect(service.dials.length).toBeGreaterThan(dials + 2));
    expect(logs).toEqual([line("closed with 1006")]);
    service.refuse(false);
    await until(() => expect(service.isConnected()).toBe(true));
    await answered();
    service.drop();
    await until(() => expect(logs).toEqual([line("closed with 1006"), line("closed with 1006")]));
    guests.stop(id);
    await until(() => expect(guests.status(id)).toBeNull());
    expect(logs).toHaveLength(2);
  });

  it("counts connections that drop at once as one outage, also when the service says something on each", async () => {
    ({ store, guests } = (stops.shift()!(), boot(dir, { channel: { origin: service.origin, credential: () => credential, retryMs: 5, retryMaxMs: 10, heartbeatMs: 60_000 } })));
    const session = await open();
    for (let round = 1; round <= 5; round += 1) {
      service.send({ type: "editors", session, count: round });
      await until(() => expect(guests.status(id)!.editors).toBe(round));
      service.drop();
      await until(() => expect([service.dials.length, service.isConnected(), guests.status(id)]).toEqual([round + 1, true, expect.objectContaining({ connected: true, editors: 0 })]));
    }
    expect(logs).toHaveLength(1);
  });

  it("counts the unanswered pings of each connection for itself", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    let up = 0;
    const channel = createGuestChannel({ origin: service.origin, credential: () => credential, connected: () => { up += 1; }, disconnected() {}, message() {}, retryMs: 5, retryMaxMs: 10, heartbeatMs: 1_000 });
    stops.push(() => channel.stop());
    try {
      service.answer(false);
      channel.start();
      await until(() => expect(up).toBe(1));
      vi.advanceTimersByTime(5_000);
      await until(() => expect(up).toBe(2));
      expect(channel.answers()).toBe(true);
      // The old connection waits for a goodbye that does not come, while the new one is up.
      service.pause();
      channel.stop();
      channel.start();
      await until(() => expect(up).toBe(3));
      vi.advanceTimersByTime(1_000);
      expect(channel.answers()).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(channel.answers()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why the first connection fails", async () => {
    service.refuse(true);
    await begin();
    await until(() => expect(service.dials.length).toBeGreaterThan(2));
    expect(logs).toEqual(["document guests: no connection to the service (Unexpected server response: 401), trying again"]);
  });

  it("is out of reach when a ping stays unanswered, and back with a late answer on the same connection", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      ({ store, guests } = (stops.shift()!(), boot(dir, { channel: { origin: service.origin, credential: () => credential, heartbeatMs: 1_000 } })));
      await open();
      const reached = () => guests.status(id)!.connected;
      service.answer(false);
      vi.advanceTimersByTime(1_000);
      expect(reached()).toBe(true);
      vi.advanceTimersByTime(1_000);
      expect(reached()).toBe(false);
      vi.advanceTimersByTime(2_000);
      service.answer(true);
      service.pong();
      await until(() => expect(reached()).toBe(true));
      vi.advanceTimersByTime(1_000);
      expect([service.dials.length, service.isConnected(), logs]).toEqual([1, true, []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dials again when the service no longer answers", async () => {
    stops.shift()!();
    ({ store, guests } = boot(dir, { channel: { origin: service.origin, credential: () => credential, retryMs: 5, retryMaxMs: 10, heartbeatMs: 30 } }));
    await open();
    await new Promise((done) => setTimeout(done, 150));
    expect(service.dials).toHaveLength(1);
    const session = service.of("open")[0]!.session, chatter = setInterval(() => { if (service.dials.length === 1) service.send({ type: "editors", session, count: 1 }); }, 10);
    service.pause();
    await until(() => expect(service.dials.length).toBeGreaterThan(1));
    clearInterval(chatter);
  });
});
