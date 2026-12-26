import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { GUEST_EDITING } from "../../shared/document-guests.ts";
import type { DocumentFrame } from "../../shared/document.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { DATA_FORMAT } from "../data-format.ts";
import { newGuestCredential } from "../documents/guest-channel.ts";
import { checkSecrets, type SecretCheck } from "../documents/secret-check.ts";
import { createDocuments } from "../host/document-wiring.ts";
import { onParsedBody } from "../harness/http.ts";
import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import { startFakeGuestService, type FakeGuestService } from "../testing/fake-guest-service.ts";
import { DOCUMENT_AGENT_ROUTE } from "./document-agent.ts";
import { PASS, type RouteContext } from "./table.ts";

const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;

let dir: string, service: FakeGuestService, credential: string | null;
let person: boolean, seen: boolean, level: BotAccessLevel, sessionEnded: boolean, saves: boolean, trashed: boolean, storeChanged: (change: { type: string; threadId: string }) => void;
let frames: DocumentFrame[], check: (input: SecretCheck) => Promise<ReturnType<typeof checkSecrets>>;
let docs: ReturnType<typeof createDocuments>, stops: Array<() => void>;

vi.mock("../atomic.ts", async (original) => {
  const real = await original<typeof import("../atomic.ts")>();
  const guarded = <A extends unknown[], R>(run: (...args: A) => R) => (...args: A): R => {
    if (!saves) throw new Error("disk full");
    return run(...args);
  };
  return { ...real, writeFileDurably: guarded(real.writeFileDurably), retryWhileLocked: guarded(real.retryWhileLocked) };
});

function boot({ constant = false, team = false } = {}) {
  const made = createDocuments({
    dataDir: dir, emit: (frame) => void frames.push(frame), markOutside: () => true, person: () => "p", language: () => "en",
    visible: () => ({ thread: () => seen, level: () => level }) as unknown as VisibleSet,
    store: {
      botByThread: (threadId: string, liveOnly = false) => (threadId === "chat" && !(liveOnly && trashed) ? { id: "scout" } : null), groupByThread: (threadId: string) => (threadId === "room" ? { memberIds: ["scout", "leo"] } : undefined),
      messagesFor: () => [], appendMessage: () => ({}), patchMessage: () => true, onChange: (listener: typeof storeChanged) => { storeChanged = listener; },
    } as never,
    guests: {
      origin: service.origin, credential: () => credential, team, person: () => person,
      sessions: { ...(constant ? {} : { on: true }), guestsWrite: true, check: (input) => check(input), versionMs: 20, againMs: 20, log: () => {}, channel: { origin: service.origin, credential: () => credential, retryMs: 10, retryMaxMs: 20 } },
    },
  });
  let down = false;
  const stop = () => { if (!down) { down = true; made.close(); } };
  stops.push(stop);
  return { made, stop };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "document-guests-"));
  credential = newGuestCredential();
  service = await startFakeGuestService(credential);
  [person, seen, level, sessionEnded, saves, trashed] = [true, true, "chat", false, true, false];
  frames = [];
  stops = [];
  check = async (input) => checkSecrets(input);
  docs = boot().made;
});
afterEach(async () => {
  saves = true;
  for (const stop of stops) stop();
  await service.stop();
  rmSync(dir, { recursive: true, force: true });
});

function document(threadId = "chat", text = "Hello") {
  const { id } = docs.store.create({ threadId, title: "Plan", creator: { kind: "person", id: "p" } })!;
  write(id, text);
  return id;
}
function write(id: string, text: string) {
  const outcome = docs.store.write(id, { author: { kind: "person", id: "p" }, base: docs.store.summary(id)!.seq, ops: [{ op: "insert", block: { type: "paragraph", text } }], pictureOk: () => true });
  expect(outcome.ok).toBe(true);
}
async function ask(method: string, id: string, body?: unknown, tail = "", reading = () => {}) {
  const path = `/api/documents/${id}/guests${tail}`, reply: { status: number; body?: any } = { status: 0 };
  const req = { headers: {} } as IncomingMessage;
  onParsedBody(req, () => (sessionEnded ? { status: 401, error: "Your session ended." } : null));
  const out = await docs.guestRoutes({
    req, res: { setHeader: () => {} } as unknown as ServerResponse, url: new URL(path, "http://127.0.0.1"), path, method, auth, readBody: (async () => { reading(); return body; }) as RouteContext["readBody"],
    json: ((_res: ServerResponse, status: number, sent: unknown) => { reply.status = status; reply.body = sent; }) as RouteContext["json"],
  });
  return out === PASS ? { status: -1 } : reply;
}
const start = (id: string, more: object = {}) => ask("POST", id, { seq: docs.store.summary(id)!.seq, ...more });
const until = <T>(look: () => T) => vi.waitFor(look, { timeout: 5_000, interval: 5 });
const news = (id: string) => frames.filter((frame) => frame.kind === "document.guests" && frame.documentId === id).length;

describe("turning editing by guests on and off", () => {
  it("is not there while the constant is off, and the constant waits for the version that writes guests", async () => {
    const id = document();
    docs = boot({ constant: true }).made;
    if (!GUEST_EDITING) for (const method of ["GET", "POST", "DELETE"]) expect((await ask(method, id, { seq: 1 })).status, method).toBe(-1);
    expect(!GUEST_EDITING || DATA_FORMAT.writes >= 3).toBe(true);
  });

  it("starts, says how it is, and stops, and tells the open windows each time", async () => {
    const id = document();
    expect(await ask("GET", id)).toEqual({ status: 200, body: { offered: true, team: false, checking: false, status: null } });
    expect(await start(id)).toMatchObject({ status: 200, body: { offered: true, status: { state: "open" } } });
    expect(news(id)).toBe(1);
    await until(() => expect(service.of("version").at(-1)?.title).toBe("Plan"));
    service.confirm(false);
    expect((await ask("DELETE", id)).body.status).toMatchObject({ state: "ending" });
    expect(news(id)).toBe(2);
    expect(docs.store.write(id, { author: { kind: "bot", id: "scout" }, base: docs.store.summary(id)!.seq, ops: [], title: "By a bot", pictureOk: () => true }).ok).toBe(true);
    service.confirm(true);
    await until(async () => expect((await ask("GET", id)).body.status).toBeNull());
  });

  it("is only for a person who is an admin and can write in the chat, and never through a bot's tool", async () => {
    const id = document(), path = `/api/documents/${id}/guests`;
    for (const method of ["GET", "POST", "DELETE"]) for (const tail of ["", "/allow"]) {
      expect(requiredScope(method, path + tail), "a member or a phone has no admin scope").toBe("admin");
      expect(serviceAllowed(method, path + tail), "a bot's shell on a shared server").toBe(false);
    }
    person = false;
    for (const method of ["GET", "POST", "DELETE"]) expect((await ask(method, id, { seq: 1 })).status, method).toBe(403);
    person = true;
    level = "view";
    expect((await start(id)).status).toBe(403);
    level = "none";
    expect((await start(id)).status).toBe(404);
    level = "chat";
    seen = false;
    expect((await start(id)).status).toBe(404);
    seen = true;
    let answer: any;
    await docs.agentRoutes({ from: { id: "scout", name: "Scout" }, threadId: "chat", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true } as never)({
      req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(DOCUMENT_AGENT_ROUTE, "http://x"), path: DOCUMENT_AGENT_ROUTE, method: "POST", auth,
      readBody: (async () => ({ action: "guests", documentId: id, seq: 1 })) as RouteContext["readBody"], json: ((_res: ServerResponse, status: number) => { answer = status; }) as RouteContext["json"],
    });
    expect(answer).toBe(400);
    expect(await ask("GET", id)).toMatchObject({ body: { status: null } });
    expect(service.of("open")).toEqual([]);
  });

  it("refuses a document of a room, and offers nothing without a credential for the channel", async () => {
    const room = document("room"), id = document();
    expect((await ask("GET", room)).body).toMatchObject({ offered: false, status: null });
    expect(await start(room)).toMatchObject({ status: 503, body: { code: "unavailable" } });
    credential = null;
    expect((await ask("GET", id)).body).toMatchObject({ offered: false });
    expect(await start(id)).toMatchObject({ status: 503, body: { code: "unavailable" } });
  });

  it.each([
    ["is no admin any more", () => { person = false; }],
    ["can't see the chat any more", () => { seen = false; }],
    ["can only read the chat now", () => { level = "view"; }],
    ["is signed out", () => { sessionEnded = true; }],
    ["put the chat in the Trash", () => { trashed = true; }],
    ["has no service any more", () => { credential = null; }],
  ])("doesn't start when the person %s once the check is done", async (_name, lose) => {
    const id = document(), done = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    check = async (input) => { asked.resolve(); await done.promise; return checkSecrets(input); };
    const starting = start(id);
    await asked.promise;
    lose();
    done.resolve();
    expect(await starting).toMatchObject({ status: 409, body: { code: "cancelled" } });
    [person, seen, level, sessionEnded, trashed] = [true, true, "chat", false, false];
    expect((await ask("GET", id)).body.status).toBeNull();
    expect(service.of("open")).toEqual([]);
  });

  it("can be stopped while it still checks", async () => {
    const id = document(), done = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    check = async (input) => { asked.resolve(); await done.promise; return checkSecrets(input); };
    const starting = start(id);
    await asked.promise;
    expect((await ask("GET", id)).body).toMatchObject({ checking: true, status: null });
    expect((await ask("DELETE", id)).body).toMatchObject({ checking: false });
    done.resolve();
    expect(await starting).toMatchObject({ body: { code: "cancelled" } });
  });

  it("names what looks like a secret, and starts once the person allows exactly that", async () => {
    const id = document("chat", `Use ${SECRET} here`);
    const refused = await start(id);
    expect(refused).toMatchObject({ status: 409, body: { code: "secrets", more: 0 } });
    expect(refused.body.found.map((one: { text: string }) => one.text)).toContain(SECRET);
    expect(await start(id, { allow: ["something else"] })).toMatchObject({ body: { code: "secrets" } });
    expect(await start(id, { allow: refused.body.found.map((one: { text: string }) => one.text) })).toMatchObject({ status: 200, body: { status: { state: "open" } } });
  });

  it("holds a later change with a secret until the person allows it, and tells the open windows both times", async () => {
    const id = document();
    await start(id);
    await until(() => expect(service.of("version")).toHaveLength(1));
    const before = news(id);
    write(id, `Use ${SECRET} here`);
    await until(() => expect(news(id)).toBe(before + 1));
    const { held } = (await ask("GET", id)).body.status;
    expect(held).toMatchObject({ failed: false, more: 0 });
    expect(JSON.stringify(service.got)).not.toContain(SECRET);
    expect((await ask("POST", id, { allow: [] }, "/allow")).status).toBe(400);
    expect((await ask("POST", id, { allow: held.found.map((one: { text: string }) => one.text) }, "/allow")).status).toBe(200);
    await until(() => expect(JSON.stringify(service.got)).toContain(SECRET));
    expect((await ask("GET", id)).body.status).not.toHaveProperty("held");
    expect(news(id)).toBeGreaterThanOrEqual(before + 3);
  });

  it("shows a guest's write in the open windows, and says so when the service ends the session", async () => {
    const id = document();
    await start(id);
    await until(() => expect(service.of("version")).toHaveLength(1));
    const session = service.of("open")[0]!.session, tab = "tab-of-one-page", base = docs.store.summary(id)!.seq;
    service.send({ type: "write", session, writeId: `${tab}_1`, editor: "guest-1", tab, base, ops: [{ op: "insert", block: { type: "paragraph", text: "From a guest" } }] });
    await until(() => expect(frames).toContainEqual({ kind: "document.changed", documentId: id, threadId: "chat", documentSeq: base + 1 }));
    const before = news(id);
    service.send({ type: "closed", session });
    await until(() => expect(news(id)).toBe(before + 1));
    expect((await ask("GET", id)).body.status).toBeNull();
  });

  it("looks at the person again once the body is read", async () => {
    const id = document();
    const reply = await ask("POST", id, { get seq() { throw new Error("read"); } } as object, "", () => { person = false; });
    expect(reply.status).toBe(403);
    expect(service.of("open")).toEqual([]);
  });

  it("ends when the chat goes to the Trash, also while it still checks or when the server stopped in between, and a restore leaves it off", async () => {
    const id = document();
    await start(id);
    await until(() => expect(service.of("version")).toHaveLength(1));
    const session = service.of("open")[0]!.session, tab = "tab-of-one-page", base = docs.store.summary(id)!.seq;
    storeChanged({ type: "thread.trashed", threadId: "another" });
    storeChanged({ type: "thread", threadId: "chat" });
    expect((await ask("GET", id)).body.status).toMatchObject({ state: "open" });
    service.confirm(false);
    trashed = true;
    storeChanged({ type: "thread.trashed", threadId: "chat" });
    expect((await ask("GET", id)).body).toMatchObject({ offered: false, status: { state: "ending" } });
    service.send({ type: "write", session, writeId: `${tab}_1`, editor: "guest-1", tab, base, ops: [{ op: "insert", block: { type: "paragraph", text: "Late" } }] });
    await until(() => expect(service.of("result")).toContainEqual(expect.objectContaining({ code: "guest_closed" })));
    expect(docs.store.summary(id)!.seq).toBe(base);
    service.confirm(true);
    trashed = false;
    await until(async () => expect((await ask("GET", id)).body).toMatchObject({ offered: true, status: null }));

    const done = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    check = async (input) => { asked.resolve(); await done.promise; return checkSecrets(input); };
    const starting = start(id);
    await asked.promise;
    storeChanged({ type: "thread.trashed", threadId: "chat" });
    done.resolve();
    expect(await starting).toMatchObject({ body: { code: "cancelled" } });

    expect((await start(id)).status).toBe(200);
    stops[0]!();
    trashed = true;
    service.confirm(false);
    docs = boot().made;
    expect((await ask("GET", id)).body.status).toMatchObject({ state: "ending" });
  });

  it("shows the right state after a restart, on or stopping", async () => {
    const on = document(), off = document();
    await start(on);
    await start(off);
    await until(() => expect(service.of("version")).toHaveLength(2));
    service.confirm(false);
    await ask("DELETE", off);
    await until(() => expect(service.of("close")).not.toHaveLength(0));
    const { session } = service.of("open").find((one) => one.session !== service.of("close")[0]!.session)!;
    stops[0]!();
    docs = boot({ team: true }).made;
    expect((await ask("GET", on)).body).toMatchObject({ team: true, status: { state: "open" } });
    expect((await ask("GET", off)).body.status).toMatchObject({ state: "ending" });
    await until(() => expect(service.of("open").filter((one) => one.session === session)).toHaveLength(2));
    service.confirm(true);
    await until(async () => expect((await ask("GET", off)).body.status).toBeNull());
    expect((await ask("GET", on)).body.status).toMatchObject({ state: "open" });
  });

  it("says when the end could not be saved, and saves it on the next Stop", async () => {
    const id = document();
    await start(id);
    service.confirm(false);
    saves = false;
    expect(await ask("DELETE", id)).toMatchObject({ status: 500, body: { code: "stop_unsaved" } });
    expect((await ask("GET", id)).body.status).toMatchObject({ state: "ending" });
    saves = true;
    expect((await ask("DELETE", id)).status).toBe(200);
  });
});
