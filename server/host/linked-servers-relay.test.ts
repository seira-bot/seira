// Links through Seira Relay: the inviter's real relay host beside phones, the fake relay, and the joiner's real dialer. A stranger's session is opened with the reference phone and the link's own keys.
import { createHmac, createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { admission, admissionHash, b64u, credentialHash, ed25519RawPublicKey, keyId, mintRelayToken, psk } from "../../companion/src/e2e/credentials.ts";
import { generateKeyPair, TRANSPORT_DIRECT, TRANSPORT_RELAY } from "../../companion/src/e2e/noise.ts";
import { dial } from "../../companion/src/e2e/phone.ts";
import { E2ERegistry, MAX_ADMISSIONS, PAIRING_SESSION_MS, type E2EGuest } from "../../companion/src/e2e/registry.ts";
import { E2ESession, type RecordTransport } from "../../companion/src/e2e/session.ts";
import { startFakeRelay, type FakeRelay } from "../../companion/test/e2e/fake-relay.ts";
import { http, json as jsonOf } from "../../companion/test/e2e/rig.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { linkAdmission, linkPsk, type LinkSecret } from "../bot-link/relay-keys.ts";
import { createCoordinator, type Coordinator, type CoordinatorHost } from "../coordinator.ts";
import { MAX_GUEST_SESSIONS, MAX_SESSIONS_PER_GUEST, PHONE_RELAY_KEY_FILE, startPhoneRelay, type PhoneRelay } from "../phone-relay.ts";
import { resolveRequestAuth } from "../request-auth.ts";
import { createLinkedServerRoutes } from "../routes/linked-servers.ts";
import type { RouteContext } from "../routes/table.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { makeTestTls, TEST_TLS_HOST } from "../testing/test-tls.ts";
import { INVITE_TTL_MS, createLinkedServers, type LinkedServerView, type LinkedServersDeps } from "./linked-servers.ts";
import { RELAY_LINKS_MAX, createRelayGuests, relayedPath, type LinkGuests } from "./linked-servers-relay.ts";
import { RELAY_ORIGIN, createRelayRoute, relayDescriptor, type RelayDescriptor } from "./linked-servers-relay-dial.ts";
import { decodeInvite, encodeInvite, hashSecret, readLinks, writeLinks } from "./linked-servers-store.ts";

const signingKey = generateKeyPairSync("ed25519").privateKey;
const NODE = "relay1.seira.bot";
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const tempDir = (label: string) => { const dir = mkdtempSync(join(tmpdir(), `linked-relay-${label}-`)); cleanup.push(() => removeTempDir(dir)); return dir; };
const until = async <T>(what: () => T | Promise<T>, label: string, ms = 10_000): Promise<NonNullable<T>> => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await what();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const fakeRelay = async (): Promise<FakeRelay> => {
  const relay = await startFakeRelay({ keys: new Map([["k1", ed25519RawPublicKey(signingKey)]]) });
  cleanup.push(() => relay.close());
  return relay;
};
const QUIET: CoordinatorHost = { validate: () => undefined, busy: () => false, run: async () => ({ ok: true, text: "" }), report: () => {}, changed: () => {},
  names: () => ({ requester: "a", assignee: "b" }), park: () => {}, levelOf: () => ({ level: "ask" }), chiefOf: () => false };
const CLI = { kind: "cli" } as const;

/** `run`: the bot of this server does the work it is handed with it. */
function links(label: string, relay: FakeRelay, { run, ...more }: Partial<LinkedServersDeps> & { run?: CoordinatorHost["run"] } = {}) {
  const dataDir = more.dataDir ?? tempDir(label);
  const rows: Array<Omit<AdminActionRow, "at">> = [], failed: string[] = [];
  let coordinator: Coordinator | undefined;
  const bot = { id: `${label}-bot`, name: `Bot of ${label}` };
  const theirs = (): Coordinator => (coordinator ??= createCoordinator({ dataDir, host: run ? made.host({ ...QUIET, run }) : QUIET, log: () => {} }));
  const made = createLinkedServers({
    dataDir, coordinator: theirs,
    bots: () => [bot], bot: (id) => (id === bot.id ? bot : undefined), level: () => "full",
    openThread: () => (run ? "work" : undefined), hasThread: () => run !== undefined, personName: () => undefined, sentRow: () => {}, resultRow: () => {}, kick: () => {},
    serverName: () => label, selfId: () => `${label}-environment`, publicOrigin: () => null,
    audit: (row) => { rows.push(row); }, attemptAllowed: () => true, attemptFailed: (key) => { failed.push(key); },
    timing: { holdMs: 300, firstRetryMs: 30, seenMs: 1_500, pace: { gapMs: 20, freshMs: 20 } }, limits: { exchanges: 5_000, sessions: 500 }, allowLoopback: true, relay: { baseUrl: () => relay.url },
    ...more,
  });
  const ticker = run && setInterval(() => theirs().tick(), 15);
  const close = () => { clearInterval(ticker); made.close(); try { coordinator?.close(); } catch { /* closed */ } };
  cleanup.push(close);
  return { made, rows, failed, dataDir, bot, close, coordinator: theirs, view: () => made.list()[0] as Exclude<LinkedServerView, { kind: "a2a" }> | undefined };
}

/** A server whose relay connection carries its phones and its links. `reached` holds what got to its own router. */
async function inviter(relay: FakeRelay, more: Parameters<typeof links>[2] = {}, hostId = randomBytes(16)) {
  const account = { hostId, nodes: [NODE] };
  const side = links("head", relay, more);
  const sessions = new SessionRegistry({ file: join(side.dataDir, "sessions.json") });
  cleanup.push(() => sessions.close());
  const reached: string[] = [];
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://server");
    reached.push(`${req.method} ${url.pathname}`);
    const gate = resolveRequestAuth(req, { sessions, cookieName: "seira_session", streamPath: "/api/events", url });
    res.writeHead(gate.auth ? 200 : gate.status, { "content-type": "application/json" }).end("{}");
  };
  const phoneRelay = startPhoneRelay({
    env: { SEIRA_PHONE_RELAY: "1", SEIRA_PHONE_RELAY_URL: relay.url }, dataDir: side.dataDir, sessions, handle, links: side.made.relayGuests,
    serverName: () => "head", publicOrigin: () => null, version: "0.1.152", refusal: null, log: () => {},
    fetchGrant: async () => {
      const iat = Math.floor(Date.now() / 1000);
      return { token: mintRelayToken({ v: 1, kid: "k1", hid: b64u(account.hostId), iid: "test-install", iat, exp: iat + 43_200 }, signingKey), hostId: b64u(account.hostId), nodes: account.nodes, expiresAt: (iat + 43_200) * 1000, refreshAfter: (iat + 3_600) * 1000 };
    },
  }) as PhoneRelay;
  cleanup.push(() => phoneRelay.stop());
  await until(() => phoneRelay.status().relay === "connected", "the relay host");
  const invite = () => {
    const answer = side.made.invite(CLI, { relay: true });
    if ("error" in answer) throw new Error(answer.error);
    return { text: answer.invite, ...decodeInvite(answer.invite)! } as { text: string; code: string; origin?: string; e2e: RelayDescriptor };
  };
  const admitted = (kind: LinkSecret, secret: string) => relay.admitted(b64u(hostId)).has(admissionHash(linkAdmission(kind, credentialHash(secret), hostId)));
  /** The relay refuses the server's token, and the next one is for another account or names other nodes. */
  const moveTo = (next: Partial<typeof account>) => { const at = relay.hosts.get(b64u(account.hostId))!; Object.assign(account, next); at.control.close(4401); };
  return { ...side, sessions, hostId, reached, phoneRelay, invite, admitted, moveTo };
}
type Inviter = Awaited<ReturnType<typeof inviter>>;

/** A session at the inviter, opened with the keys of `secret` as anyone who holds it could. */
function openAs(relay: FakeRelay, head: Inviter, e2e: RelayDescriptor, kind: LinkSecret, secret: string): Promise<E2ESession<never>> {
  const k = Buffer.from(e2e.k, "base64url"), hash = credentialHash(secret);
  return dial({ url: `${relay.url}/v1/phone`, transportByte: TRANSPORT_RELAY, remoteStatic: k, psk: linkPsk(kind, hash, keyId(k)), app: "test/1", relay: { hostId: head.hostId, adm: linkAdmission(kind, hash, head.hostId) } });
}
const JSON_TYPE = { "content-type": "application/json" };
const syncBody = JSON.stringify({ ack: 0, frames: [], wait: 0 });
const sync = async (session: E2ESession<never>, token: string) => (await http(session, "POST", "/api/linked-servers/sync", { token, body: syncBody, headers: JSON_TYPE })).status;

/** A link made through the relay by hand: its token, and a session of its own. */
async function linked(relay: FakeRelay, head: Inviter, name = "branch") {
  const { code, e2e } = head.invite();
  await until(() => head.admitted("invite", code), "the invite's admission");
  const invited = await openAs(relay, head, e2e, "invite", code);
  const answer = await http(invited, "POST", "/api/linked-servers/accept", { body: JSON.stringify({ code, place: { id: `${name}-environment`, name } }), headers: JSON_TYPE });
  expect(answer.status).toBe(200);
  const token = String(jsonOf(answer).token), id = head.made.list().at(-1)!.id;
  await invited.closed;
  await until(() => head.admitted("link", token), "the link's admission");
  return { token, id, code, e2e, session: await openAs(relay, head, e2e, "link", token) };
}

/** A paired phone of the inviter, and its session through the relay. */
async function phone(relay: FakeRelay, head: Inviter) {
  const opened = head.sessions.openPairing({ scopes: ["client"] });
  const value = new URL(head.phoneRelay.invite(opened.credential, "head", null)!).searchParams.get("e2e")!;
  const k = Buffer.from((JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { k: string }).k, "base64url");
  const token = opened.credential, hash = credentialHash(token);
  return until(() => dial({ url: `${relay.url}/v1/phone`, transportByte: TRANSPORT_RELAY, remoteStatic: k, psk: psk(hash, keyId(k)), app: "test/1", relay: { hostId: head.hostId, adm: admission(hash, head.hostId) } }).catch(() => null), "the pairing session");
}

describe("what opens a relay session for a link", () => {
  it("derives each value from the stored hash under its own label", () => {
    const secret = "lsk_example", hash = createHash("sha256").update(secret).digest(), bound = Buffer.alloc(16, 7);
    const expected = (label: string) => createHmac("sha256", hash).update(Buffer.concat([Buffer.from(label), bound])).digest("hex");
    expect(hash.toString("hex")).toBe(hashSecret(secret));
    const values = [
      [linkPsk("invite", hash, bound), "seira-link invite psk v1"], [linkAdmission("invite", hash, bound), "seira-link invite admission v1"],
      [linkPsk("link", hash, bound), "seira-link psk v1"], [linkAdmission("link", hash, bound), "seira-link admission v1"],
    ] as const;
    for (const [value, label] of values) expect(value.toString("hex"), label).toBe(expected(label));
    expect(new Set([...values.map(([value]) => value.toString("hex")), psk(hash, bound).toString("hex"), admission(hash, bound).toString("hex")]).size).toBe(6);
  });

  it("matches only a link's own methods and paths, and never a path that needs decoding or normalising", () => {
    expect(relayedPath("invite", "POST", "/api/linked-servers/accept")).toBe("/api/linked-servers/accept");
    expect(relayedPath("link", "POST", "/api/linked-servers/sync?x=/api/bots")).toBe("/api/linked-servers/sync");
    expect(relayedPath("link", "GET", "/api/linked-servers/file?id=1&name=..%2Fa")).toBe("/api/linked-servers/file");
    expect(relayedPath("link", "PUT", "/api/linked-servers/file")).toBe("/api/linked-servers/file");
    for (const [kind, method, target] of [
      ["invite", "POST", "/api/linked-servers/sync"], ["invite", "GET", "/api/linked-servers/file"], ["link", "POST", "/api/linked-servers/accept"],
      ["link", "GET", "/api/linked-servers/sync"], ["link", "DELETE", "/api/linked-servers/file"], ["link", "post", "/api/linked-servers/sync"], ["link", undefined, "/api/linked-servers/sync"],
      ["link", "POST", "/api/linked-servers/%73ync"], ["link", "POST", "/api/linked-servers%2Fsync"], ["link", "POST", "/api/linked-servers/%2e%2e/linked-servers/sync"],
      ["link", "POST", "/api/bots/../linked-servers/sync"], ["link", "POST", "/api/linked-servers/sync/.."], ["link", "POST", "/api/linked-servers/sync/../../bots"], ["link", "POST", "/api/linked-servers/./sync"],
      ["link", "POST", "//api/linked-servers/sync"], ["link", "POST", "/api//linked-servers/sync"], ["link", "POST", "/api\\linked-servers\\sync"], ["link", "POST", "/api/linked-servers/sync/"], ["link", "POST", "/API/linked-servers/sync"],
      ["link", "POST", "http://linked-server.invalid/api/linked-servers/sync"], ["link", "POST", "/api/linked-servers/sync#x"], ["link", "POST", "/api/linked-servers/sync%3Fx"], ["link", "GET", "/api/bots?/api/linked-servers/file"], ["link", "POST", undefined],
    ] as const) expect(relayedPath(kind, method, target), `${kind} ${method} ${target}`).toBeNull();
  });

  it("leaves the relay's admission room to phones before links", () => {
    const hostId = randomBytes(16);
    const device = (n: number) => ({ id: `phone-${n}`, tokenHash: hashSecret(`phone ${n}`) });
    const guests: E2EGuest[] = Array.from({ length: 9 }, (_, n) => ({ id: `link:${n}`, psk: randomBytes(32), admHash: `guest-${n}`, once: false }));
    const registry = new E2ERegistry({ records: () => Array.from({ length: 27 }, (_, n) => device(n)), pairingWindows: () => [], confirm: () => {}, markE2E: () => {} }, () => guests);
    registry.setKey(generateKeyPair());
    registry.setRelay({ hostId, nodes: [NODE] });
    const set = registry.admissionSet();
    expect(set).toHaveLength(MAX_ADMISSIONS);
    for (let n = 0; n < 27; n += 1) expect(set).toContain(admissionHash(admission(credentialHash(`phone ${n}`), hostId)));
    expect(set.filter((one) => one.startsWith("guest-"))).toEqual(["guest-0", "guest-1", "guest-2", "guest-3", "guest-4"]);
  });
});

describe("a guest of the relay host", () => {
  const NO_PHONES = { records: () => [], pairingWindows: () => [], confirm: () => {}, markE2E: () => {} };
  const guest = (id: string, once: boolean): E2EGuest => ({ id, psk: randomBytes(32), admHash: `adm-${id}`, once });
  function registryOf(guests: () => E2EGuest[]) {
    const key = generateKeyPair(), registry = new E2ERegistry(NO_PHONES, guests);
    registry.setKey(key);
    registry.setRelay({ hostId: randomBytes(16), nodes: [NODE] });
    return { registry, key };
  }

  it("has a key on the relay only, never on a direct route", () => {
    const { registry } = registryOf(() => [guest("link:a", false)]);
    expect(registry.candidates(TRANSPORT_RELAY).map((one) => one.id)).toEqual([{ kind: "guest", id: "link:a", admHash: "adm-link:a", once: false }]);
    expect(registry.candidates(TRANSPORT_DIRECT)).toEqual([]);
  });

  it("with one use stays admitted for its session, which ends after 150 seconds", async () => {
    vi.useFakeTimers();
    try {
      const invite = guest("invite:a", true), link = guest("link:b", false);
      let named = [invite, link];
      const { registry, key } = registryOf(() => named);
      const open = async (one: E2EGuest) => {
        const near: { session?: E2ESession<never> } = {}, far: { session?: { receive(data: Uint8Array, binary: boolean): void; transportClosed(code: number): void } } = {};
        const to = (end: typeof far): RecordTransport => ({ send: (data) => { const copy = Buffer.from(data); queueMicrotask(() => end.session?.receive(copy, true)); }, close: (code) => { queueMicrotask(() => end.session?.transportClosed(code)); }, bufferedAmount: 0, onceDrained: (listener) => listener() });
        far.session = registry.accept(to(near), TRANSPORT_RELAY, "relay", () => Promise.reject(new Error("no streams")))!;
        near.session = E2ESession.phone({ transport: to(far), transportByte: TRANSPORT_RELAY, remoteStatic: key.publicKey, psk: one.psk, app: "test/1" });
        await near.session.ready;
        return near.session;
      };
      const once = await open(invite), lasting = await open(link);
      named = [link];
      expect(registry.admissionSet()).toEqual(["adm-invite:a", "adm-link:b"]);
      await vi.advanceTimersByTimeAsync(PAIRING_SESSION_MS - 1);
      expect([once.state, lasting.state]).toEqual(["open", "open"]);
      await vi.advanceTimersByTimeAsync(1);
      expect([once.state, lasting.state]).toEqual(["closed", "open"]);
      expect(registry.admissionSet()).toEqual(["adm-link:b"]);
      lasting.shutdown();
    } finally { vi.useRealTimers(); }
  });

  it("with a live session keeps its place when the set is full, and a new value waits for room", async () => {
    const old = Array.from({ length: MAX_ADMISSIONS }, (_, n) => guest(`link:${n}`, false)), last = old.at(-1)!;
    let named = old.slice(0, -1);
    const { registry, key } = registryOf(() => named);
    expect(registry.guestRoom()).toBe(1);
    named = old;
    expect(registry.guestRoom()).toBe(0);
    const near: { session?: E2ESession<never> } = {}, far: { session?: { receive(data: Uint8Array, binary: boolean): void; transportClosed(code: number): void } } = {};
    const to = (end: typeof far): RecordTransport => ({ send: (data) => { const copy = Buffer.from(data); queueMicrotask(() => end.session?.receive(copy, true)); }, close: (code) => { queueMicrotask(() => end.session?.transportClosed(code)); }, bufferedAmount: 0, onceDrained: (listener) => listener() });
    far.session = registry.accept(to(near), TRANSPORT_RELAY, "relay", () => Promise.reject(new Error("no streams")))!;
    near.session = E2ESession.phone({ transport: to(far), transportByte: TRANSPORT_RELAY, remoteStatic: key.publicKey, psk: last.psk, app: "test/1" });
    await near.session.ready;
    named = [guest("link:new", false), ...old];
    const set = registry.admissionSet();
    expect(set).toHaveLength(MAX_ADMISSIONS);
    expect(set).toContain(last.admHash);
    expect(registry.leftOut(set)).toEqual([]);
    expect(registry.leftOut(set.filter((one) => one !== last.admHash))).toEqual([last.id]);
    near.session.shutdown();
  });

  it("passes on only the headers that a link's requests need", async () => {
    let seen: IncomingMessage["headers"] = {};
    const { guests } = createRelayGuests({ file: { v: 1, links: [], invites: [] }, now: Date.now, live: () => true, tooMany: "", replaced: "", accept: async () => {}, evicted: () => {}, moved: () => {}, exchange: async ({ req }) => { seen = req.headers; } });
    const kept = { authorization: "Bearer lsk_x", "content-type": "application/json", "content-length": "2", "transfer-encoding": "chunked", "x-seira-bot-link": "2" };
    const headers: Record<string, string> = { ...kept, host: "127.0.0.1", cookie: "seira_session=x", origin: "https://a.example", "x-forwarded-for": "127.0.0.1", "x-seira-cli-owner": "x", "accept-encoding": "gzip" };
    await guests.serve("link:0123456789abcdef", { method: "POST", url: "/api/linked-servers/sync", headers, resume: () => {} } as unknown as IncomingMessage, {} as ServerResponse);
    expect(seen).toEqual(kept);
  });
});

describe("the invite's relay route", () => {
  const key = b64u(generateKeyPair().publicKey), e2e: RelayDescriptor = { v: 1, k: key, h: b64u(randomBytes(16)), r: [NODE] };
  const raw = (body: unknown) => `seira-link:${Buffer.from(JSON.stringify(body)).toString("base64url")}`;
  const base = { name: "Head office", code: "A".repeat(43) };

  it("is version 2 with it, and stays version 1 without it", () => {
    expect(decodeInvite(encodeInvite({ ...base, e2e }))).toEqual({ ...base, e2e });
    expect(decodeInvite(encodeInvite({ ...base, origin: "https://a.example", e2e }))).toEqual({ ...base, origin: "https://a.example", e2e });
    const first = encodeInvite({ ...base, origin: "https://a.example" });
    expect(JSON.parse(Buffer.from(first.slice("seira-link:".length), "base64url").toString("utf8"))).toEqual({ v: 1, origin: "https://a.example", ...base });
  });

  it("is refused when it names another relay, a wrong key or host, or a version that does not carry it", () => {
    expect(decodeInvite(raw({ v: 2, ...base, e2e }))).not.toBeNull();
    for (const [why, body] of Object.entries({
      "no route": { v: 2, ...base, origin: "https://a.example" }, "version 1 with a route": { v: 1, ...base, origin: "https://a.example", e2e }, "version 1 without origin": { v: 1, ...base },
      "another host": { v: 2, ...base, e2e: { ...e2e, r: ["relay1.seira.bot.example"] } }, "an address": { v: 2, ...base, e2e: { ...e2e, r: ["127.0.0.1"] } }, "a port": { v: 2, ...base, e2e: { ...e2e, r: ["relay1.seira.bot:8443"] } },
      "no node": { v: 2, ...base, e2e: { ...e2e, r: [] } }, "no host id": { v: 2, ...base, e2e: { v: 1, k: key } }, "a short host id": { v: 2, ...base, e2e: { ...e2e, h: "AAAA" } },
      "a key off the curve": { v: 2, ...base, e2e: { ...e2e, k: b64u(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])) } }, "a later route": { v: 2, ...base, e2e: { ...e2e, v: 2 } }, "a later invite": { v: 3, ...base, e2e },
    })) expect(decodeInvite(raw(body)), why).toBeNull();
    expect(relayDescriptor(b64u(Buffer.from(JSON.stringify(e2e))))).toBeNull();
  });
});

describe("a link through Seira Relay", () => {
  it("is made with an invite that has no address, carries frames both ways, and comes back after a restart", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = links("branch", relay);
    expect(head.made.invite(CLI)).toEqual({ error: "no_address" });
    const invite = head.invite();
    expect(invite.origin).toBeUndefined();
    expect(invite.e2e).toEqual({ v: 1, k: expect.any(String), h: b64u(head.hostId), r: [NODE] });
    await until(() => head.admitted("invite", invite.code), "the invite's admission");
    expect(await branch.made.join(invite.text, CLI)).toMatchObject({ name: "head", role: "joiner", route: "relay" });
    await until(() => branch.view()?.state === "online" && head.view()?.state === "online", "both online");
    expect(head.view()).toMatchObject({ name: "branch", role: "inviter", route: "relay" });
    expect(head.rows.map((row) => [row.action, row.after?.route])).toEqual([["linked-server.invite", "relay"], ["linked-server.accept", "relay"]]);
    expect(branch.rows.map((row) => [row.action, row.after?.route])).toEqual([["linked-server.join", "relay"]]);

    head.made.update(head.view()!.id, { exposed: [head.bot.id] }, CLI);
    branch.made.update(branch.view()!.id, { exposed: [branch.bot.id] }, CLI);
    await until(() => branch.view()!.bots.length === 1 && head.view()!.bots.length === 1, "the exposed bots");
    expect(branch.view()!.bots[0]).toMatchObject({ name: "Bot of head" });
    expect(head.view()!.bots[0]).toMatchObject({ name: "Bot of branch" });

    const kept = readFileSync(join(head.dataDir, "linked-servers", "links.json"), "utf8");
    expect(kept).not.toMatch(/lsk_/u);
    expect(kept).not.toContain(invite.code);
    expect(head.reached).toEqual([]);

    branch.close();
    await until(() => head.view()?.state === "offline", "the joiner gone");
    const again = links("branch", relay, { dataDir: branch.dataDir });
    again.made.start();
    await until(() => again.view()?.state === "online" && head.view()?.state === "online", "online after a restart");
  }, 30_000);

  it("lets no used or expired invite open a session", async () => {
    let skew = 0;
    const relay = await fakeRelay(), head = await inviter(relay, { now: () => Date.now() + skew }), branch = links("branch", relay), late = links("late", relay);
    const used = await linked(relay, head);
    await until(() => !head.admitted("invite", used.code), "the used invite out of the admission set");
    await expect(openAs(relay, head, used.e2e, "invite", used.code)).rejects.toMatchObject({ code: 4404 });
    await expect(branch.made.join(encodeInvite({ name: "head", code: used.code, e2e: used.e2e }), CLI)).rejects.toMatchObject({ status: 502 });

    const expired = head.invite();
    await until(() => head.admitted("invite", expired.code), "the second invite's admission");
    skew = INVITE_TTL_MS + 1_000;
    // The relay may still admit it until the next refresh: the server itself has no key for it any more.
    await expect(openAs(relay, head, expired.e2e, "invite", expired.code)).rejects.toMatchObject({ code: expect.toBeOneOf([4001, 4404]) });
    await expect(late.made.join(expired.text, CLI)).rejects.toMatchObject({ status: 502 });
    await until(() => !head.admitted("invite", expired.code), "the expired invite out of the admission set");
    expect(head.made.list()).toHaveLength(1);
    expect([...branch.made.list(), ...late.made.list()]).toEqual([]);
  }, 40_000);

  it("answers 404 to every other route before the server's own router, in a link's session and in an invite's", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), link = await linked(relay, head), { code, e2e } = head.invite();
    await until(() => head.admitted("invite", code), "the invite's admission");
    const invited = await openAs(relay, head, e2e, "invite", code);
    const ask = async (session: E2ESession<never>, method: string, path: string, token?: string) => (await http(session, method, path, { ...(token ? { token } : {}), ...(method === "GET" ? {} : { body: "{}", headers: JSON_TYPE }) })).status;
    for (const [method, path] of [["GET", "/api/bots"], ["GET", "/api/health"], ["POST", "/api/pair"], ["GET", "/api/linked-servers"], ["POST", "/api/linked-servers/invites"], ["POST", "/api/linked-servers/accept"],
      ["POST", "/api/linked-servers/%73ync"], ["GET", "/api/linked-servers/file/../../bots"], ["GET", "/api/linked-servers/file/%2e%2e/%2e%2e/bots"], ["GET", "//"], ["DELETE", "/api/linked-servers/file"]] as const) {
      expect(await ask(link.session, method, path, link.token), `link: ${method} ${path}`).toBe(404);
    }
    for (const [method, path] of [["POST", "/api/linked-servers/sync"], ["GET", "/api/linked-servers/file?id=a&way=out&index=0&name=a"], ["GET", "/api/health"]] as const) expect(await ask(invited, method, path, link.token), `invite: ${method} ${path}`).toBe(404);
    expect(head.reached).toEqual([]);
    expect(await sync(link.session, link.token)).toBe(200);
  }, 30_000);

  it("refuses another link's token in a session, counts it, and locks only that link's relay route", async () => {
    let skew = 0;
    const relay = await fakeRelay(), head = await inviter(relay, { now: () => Date.now() + skew });
    const a = await linked(relay, head, "a"), b = await linked(relay, head, "b");
    expect(await sync(a.session, a.token)).toBe(200);
    for (let n = 0; n < 4; n += 1) expect(await sync(a.session, b.token)).toBe(401);
    expect(await sync(a.session, a.token)).toBe(200);
    expect(await sync(a.session, b.token)).toBe(401);
    expect(await sync(a.session, a.token)).toBe(429);
    await a.session.closed;
    await until(() => !head.admitted("link", a.token), "the locked link out of the admission set");
    await expect(openAs(relay, head, a.e2e, "link", a.token)).rejects.toMatchObject({ code: 4404 });
    expect(await sync(b.session, b.token)).toBe(200);
    expect(head.failed).toEqual([]);
    skew = 5 * 60_000 + 1_000;
    const back = await until(() => openAs(relay, head, a.e2e, "link", a.token).catch(() => null), "the lock's end");
    expect(await sync(back, a.token)).toBe(200);
  }, 40_000);

  it("takes in an invite's session only that invite's code", async () => {
    const relay = await fakeRelay(), head = await inviter(relay, { publicOrigin: () => "https://head.example" });
    const other = head.made.invite(CLI) as { invite: string }, own = head.invite();
    expect(own.origin).toBe("https://head.example");
    await until(() => head.admitted("invite", own.code), "the invite's admission");
    const session = await openAs(relay, head, own.e2e, "invite", own.code);
    const accept = async (code: string) => (await http(session, "POST", "/api/linked-servers/accept", { body: JSON.stringify({ code, place: { id: "x", name: "x" } }), headers: JSON_TYPE })).status;
    for (let n = 0; n < 5; n += 1) expect(await accept(decodeInvite(other.invite)!.code)).toBe(403);
    expect(await accept(own.code)).toBe(429);
    await session.closed;
    await until(() => !head.admitted("invite", own.code), "the locked invite out of the admission set");
    expect(head.made.list()).toEqual([]);
    // An invite over https opens no relay session at all.
    await expect(openAs(relay, head, own.e2e, "invite", decodeInvite(other.invite)!.code)).rejects.toMatchObject({ code: 4404 });
  }, 30_000);

  it("keeps phones and links apart: neither one's credential works in the other's session", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), link = await linked(relay, head);
    const pairing = await phone(relay, head);
    const device = head.sessions.issue({ label: "Laptop", scopes: ["admin", "client"] });
    expect(await sync(link.session, device.token)).toBe(401);
    expect((await http(link.session, "GET", "/api/bots", { token: device.token })).status).toBe(404);
    expect(head.reached).toEqual([]);

    for (const [method, path] of [["POST", "/api/linked-servers/sync"], ["POST", "/api/linked-servers/accept"], ["GET", "/api/linked-servers/file"], ["POST", "/api/x/../linked-servers/sync"]] as const) {
      expect((await http(pairing, method, path, { token: link.token, ...(method === "POST" ? { body: syncBody, headers: JSON_TYPE } : {}) })).status, path).toBe(404);
    }
    expect(head.reached).toEqual([]);
    expect((await http(pairing, "GET", "/api/health")).status).not.toBe(404);
    expect(head.reached).toEqual(["GET /api/health"]);
    expect(await sync(link.session, link.token)).toBe(200);
  }, 30_000);

  it("carries nothing more once the inviter removes it: its session, its credential and its admission stop", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = links("branch", relay), hand = await linked(relay, head, "hand");
    await branch.made.join(head.invite().text, CLI);
    await until(() => branch.view()?.state === "online", "the joiner online");
    const [first, second] = head.made.list();
    expect(await sync(hand.session, hand.token)).toBe(200);
    await head.made.remove(first!.id, CLI);
    expect(await sync(hand.session, hand.token)).toBe(401);
    await hand.session.closed;
    await until(() => !head.admitted("link", hand.token), "the removed link out of the admission set");
    await expect(openAs(relay, head, hand.e2e, "link", hand.token)).rejects.toMatchObject({ code: 4404 });

    expect(branch.view()?.state).toBe("online");
    await head.made.remove(second!.id, CLI);
    await until(() => branch.view()?.state === "ended", "the joiner told");
  }, 30_000);

  it("tells a joiner that has no request open inside its session, and never with the relay's own close", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), kept = await linked(relay, head, "kept"), gone = await linked(relay, head, "gone");
    const saidRemoved: string[] = [];
    const routeOf = (one: typeof kept, name: string) => {
      const made = createRelayRoute({ descriptor: one.e2e, kind: "link", secret: () => one.token, removed: () => { saidRemoved.push(name); }, allowLoopback: true, baseUrl: () => relay.url });
      cleanup.push(() => made.close());
      return made.fetch(`${RELAY_ORIGIN}/api/linked-servers/sync`, { method: "POST", headers: { ...JSON_TYPE, authorization: `Bearer ${one.token}` }, body: syncBody });
    };
    expect([(await routeOf(kept, "kept")).status, (await routeOf(gone, "gone")).status]).toEqual([200, 200]);
    await head.made.remove(gone.id, CLI);
    await until(() => saidRemoved.length > 0, "the removal inside the session");
    await until(() => !head.admitted("link", gone.token), "the removed link out of the admission set");
    relay.forgeClose(4001);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(saidRemoved).toEqual(["gone"]);
  }, 30_000);

  it("tells a removed link so also when another link's sessions end in the same moment", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), locked = await linked(relay, head, "locked"), gone = await linked(relay, head, "gone");
    for (let n = 0; n < 5; n += 1) await sync(locked.session, "slt_wrong");
    await head.made.remove(gone.id, CLI);
    await gone.session.closed;
    expect(gone.session.removed).toBe(true);
    await locked.session.closed;
    expect(locked.session.removed).toBe(false);
  }, 30_000);

  it("ends the session and the admission of a link whose joiner stayed away for 30 days", async () => {
    let skew = 0;
    const relay = await fakeRelay(), head = await inviter(relay, { now: () => Date.now() + skew }), away = await linked(relay, head, "away");
    skew = 31 * 24 * 60 * 60_000;
    head.made.start();
    expect(head.view()?.state).toBe("ended");
    await away.session.closed;
    await until(() => !head.admitted("link", away.token), "the expired link out of the admission set");
  }, 30_000);

  it("comes back when the inviter restarts, and still ends when the inviter then removes it", async () => {
    const relay = await fakeRelay(), before = await inviter(relay), branch = links("branch", relay);
    await branch.made.join(before.invite().text, CLI);
    await until(() => branch.view()?.state === "online" && before.view()?.state === "online", "online");
    before.phoneRelay.stop();
    before.close();
    before.sessions.close();
    await until(() => branch.view()?.state === "offline", "the inviter gone");
    const head = await inviter(relay, { dataDir: before.dataDir }, before.hostId);
    head.made.start();
    await until(() => branch.view()?.state === "online" && head.view()?.state === "online", "online after the restart");
    expect(head.view()).toMatchObject({ name: "branch", role: "inviter", route: "relay" });
    await head.made.remove(head.view()!.id, CLI);
    await until(() => branch.view()?.state === "ended", "the joiner told");
  }, 30_000);

  it("tells the inviter when the joiner removes it", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = links("branch", relay);
    await branch.made.join(head.invite().text, CLI);
    await until(() => head.view()?.state === "online", "online");
    await branch.made.remove(branch.view()!.id, CLI);
    expect(branch.made.list()).toEqual([]);
    await until(() => head.view()?.state === "ended", "the inviter told");
    await until(() => relay.admitted(b64u(head.hostId)).size === 0, "the ended link out of the admission set");
    expect(head.invite().e2e).toBeDefined();
  }, 30_000);

  it.each([4001, 4404, 4000])("is offline, not ended, when the relay closes its sessions with %i", async (code) => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = links("branch", relay);
    await branch.made.join(head.invite().text, CLI);
    await until(() => branch.view()?.state === "online", "online");
    const states = new Set<string>();
    const watch = setInterval(() => { states.add(branch.view()!.state); }, 2);
    cleanup.push(() => clearInterval(watch));
    // A relay that also breaks every new handshake.
    relay.tamper = () => randomBytes(200);
    relay.forgeClose(code);
    await until(() => branch.view()?.state === "offline", "offline");
    await new Promise((resolve) => setTimeout(resolve, 300));
    relay.tamper = null;
    await until(() => branch.view()?.state === "online", "back online");
    expect(states.has("ended")).toBe(false);
  }, 30_000);

  it("keeps the bounds: one open relay invite, a fixed number of relayed links, and few sessions for each", async () => {
    const relay = await fakeRelay(), head = await inviter(relay, { publicOrigin: () => "https://head.example" });
    const carried = [];
    for (let n = 0; n < RELAY_LINKS_MAX - 1; n += 1) carried.push(await linked(relay, head, `p${n}`));
    const { code, e2e } = head.invite();
    expect(head.made.invite(CLI, { relay: true })).toEqual({ error: "relay_invite_open" });
    await until(() => head.admitted("invite", code), "the invite's admission");
    const invited = await openAs(relay, head, e2e, "invite", code);
    const accepted = await http(invited, "POST", "/api/linked-servers/accept", { body: JSON.stringify({ code, place: { id: "x", name: "x" } }), headers: JSON_TYPE });
    expect(accepted.status).toBe(200);
    expect(head.made.invite(CLI, { relay: true })).toEqual({ error: "relay_full" });
    carried.push({ token: String(jsonOf(accepted).token) });

    // A link made over https has no way in through the relay.
    const direct = createServer((req, res) => { const url = new URL(req.url ?? "/", "http://127.0.0.1"); void head.made.serve({ req, res, url, path: url.pathname, method: req.method ?? "GET" }); });
    await new Promise<void>((resolve) => direct.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((resolve) => { direct.closeAllConnections(); direct.close(resolve); }));
    const overHttps = decodeInvite((head.made.invite(CLI) as { invite: string }).invite)!;
    const taken = await fetch(`http://127.0.0.1:${(direct.address() as AddressInfo).port}/api/linked-servers/accept`, { method: "POST", headers: JSON_TYPE, body: JSON.stringify({ code: overHttps.code, place: { id: "y", name: "y" } }) });
    const { token } = await taken.json() as { token: string };
    expect(head.made.list().map((one) => (one as { route?: string }).route)).toEqual([...Array(RELAY_LINKS_MAX).fill("relay"), undefined]);
    await expect(openAs(relay, head, e2e, "link", token)).rejects.toMatchObject({ code: 4404 });
    await until(() => relay.admitted(b64u(head.hostId)).size === RELAY_LINKS_MAX, "every link admitted");

    const held: Array<E2ESession<never>[]> = [];
    for (const one of carried) {
      const own: E2ESession<never>[] = [];
      for (let i = 0; i <= MAX_SESSIONS_PER_GUEST; i += 1) own.push(await openAs(relay, head, e2e, "link", one.token));
      held.push(own);
    }
    const open = () => held.map((own) => own.filter((session) => session.state === "open").length);
    await until(() => open().reduce((sum, one) => sum + one, 0) <= MAX_GUEST_SESSIONS && Math.max(...open()) <= MAX_SESSIONS_PER_GUEST, "the session bounds");
    expect(Math.min(...open())).toBeGreaterThanOrEqual(1);
    const evicted = head.rows.filter((row) => row.action === "linked-server.relay-evict");
    expect(evicted.length).toBeGreaterThan(0);
    expect(evicted[0]).toMatchObject({ category: "linked-server", target: { kind: "linked-server", name: "p0" }, actor: { kind: "linked-server" }, after: { reason: "own", count: 1 } });
    expect(new Set(evicted.map((row) => row.target?.id)).size).toBe(evicted.length);
    expect((await http(await phone(relay, head), "GET", "/api/health")).status).not.toBe(404);
  }, 40_000);

  it("takes no link past the bound, also with an invite that was already open", async () => {
    const relay = await fakeRelay(), before = await inviter(relay);
    for (let n = 0; n < RELAY_LINKS_MAX; n += 1) await linked(relay, before, `p${n}`);
    before.phoneRelay.stop();
    before.close();
    const code = randomBytes(32).toString("base64url"), saved = readLinks(before.dataDir), dataDir = tempDir("again");
    cpSync(join(before.dataDir, "linked-servers"), join(dataDir, "linked-servers"), { recursive: true });
    writeLinks(dataDir, { ...saved, invites: [{ hash: hashSecret(code), expiresAt: Date.now() + INVITE_TTL_MS, relay: true }] });
    const head = await inviter(relay, { dataDir });
    const e2e = JSON.parse(Buffer.from(new URL(head.phoneRelay.invite(head.sessions.openPairing().credential, "head", null)!).searchParams.get("e2e")!, "base64url").toString("utf8")) as RelayDescriptor;
    await until(() => head.admitted("invite", code), "the invite's admission");
    const session = await openAs(relay, head, e2e, "invite", code);
    expect((await http(session, "POST", "/api/linked-servers/accept", { body: JSON.stringify({ code, place: { id: "x", name: "x" } }), headers: JSON_TYPE })).status).toBe(409);
    expect(head.made.list()).toHaveLength(RELAY_LINKS_MAX);
  }, 40_000);

  it("makes no relay invite where the relay does not run", () => {
    const alone = createLinkedServersWithoutRelay();
    expect(alone.invite(CLI, { relay: true })).toEqual({ error: "no_relay" });
    expect(alone.relayReady()).toBe(false);
    expect(alone.invite(CLI)).toMatchObject({ invite: expect.any(String) });
  });
});

function createLinkedServersWithoutRelay() {
  return links("alone", { url: "ws://127.0.0.1:9" } as FakeRelay, { publicOrigin: () => "https://alone.example" }).made;
}

describe("the joiner's requests through the relay", () => {
  const SECRET = "lsk_test";
  /** A relay host whose one guest is answered by `serve`. */
  async function host(relay: FakeRelay, serve: LinkGuests["serve"], secrets: Array<[LinkSecret, string]> = [["link", SECRET]], streamDeadlines?: { headersMs: number; requestMs: number }) {
    const dataDir = tempDir("host"), hostId = randomBytes(16);
    const sessions = new SessionRegistry({ file: join(dataDir, "sessions.json") });
    let descriptor: () => unknown = () => null;
    const guests: LinkGuests = { serve, evicted: () => {}, moved: () => {}, attach: (one) => { descriptor = () => one.descriptor(); },
      named: (id, hid) => secrets.map(([kind, secret]) => ({ id: `${kind}:x`, psk: linkPsk(kind, credentialHash(secret), id), admHash: admissionHash(linkAdmission(kind, credentialHash(secret), hid)), once: false })) };
    const iat = Math.floor(Date.now() / 1000);
    const phoneRelay = startPhoneRelay({ env: { SEIRA_PHONE_RELAY: "1", SEIRA_PHONE_RELAY_URL: relay.url }, dataDir, sessions, handle: () => {}, links: guests, ...(streamDeadlines ? { streamDeadlines } : {}), serverName: () => "h", publicOrigin: () => null, version: "0.1.152", refusal: null, log: () => {},
      fetchGrant: async () => ({ token: mintRelayToken({ v: 1, kid: "k1", hid: b64u(hostId), iid: "test-install", iat, exp: iat + 43_200 }, signingKey), hostId: b64u(hostId), nodes: [NODE], expiresAt: (iat + 43_200) * 1000, refreshAfter: (iat + 3_600) * 1000 }) })!;
    cleanup.push(() => sessions.close(), () => phoneRelay.stop());
    await until(() => relay.admitted(b64u(hostId)).size > 0, "the host");
    return relayDescriptor(descriptor())!;
  }
  const route = (relay: FakeRelay, descriptor: RelayDescriptor) => {
    const made = createRelayRoute({ descriptor, kind: "link", secret: () => SECRET, allowLoopback: true, baseUrl: () => relay.url });
    cleanup.push(() => made.close());
    return made;
  };

  it("carry files whole both ways over one session, more of them than it has streams", async () => {
    const relay = await fakeRelay(), big = randomBytes(5_000_000);
    const descriptor = await host(relay, async (_id, req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      if (req.method === "PUT") res.end(`${body.equals(big)} ${req.headers["content-length"]}`);
      else res.end(req.url?.endsWith("big") ? big : "small");
    });
    const { fetch: ask } = route(relay, descriptor);
    expect(await (await ask(`${RELAY_ORIGIN}/a`, { method: "PUT", body: new Blob([big]) })).text()).toBe(`true ${big.length}`);
    expect(Buffer.from(await (await ask(`${RELAY_ORIGIN}/big`)).arrayBuffer()).equals(big)).toBe(true);
    for (let n = 0; n < 100; n += 1) expect(await (await ask(`${RELAY_ORIGIN}/a?n=${n}`)).text()).toBe("small");
    expect([...relay.hosts.values()][0]!.sessions.size).toBe(1);
  }, 30_000);

  it("give a file on its way in longer than any other request body", async () => {
    const relay = await fakeRelay(), cut: string[] = [];
    const descriptor = await host(relay, async (_id, req) => { req.on("error", () => {}).once("close", () => { cut.push(`${req.method} ${req.url}`); }).resume(); }, undefined, { headersMs: 1_000, requestMs: 200 });
    const { fetch: ask } = route(relay, descriptor);
    const stalled = (method: string, path: string) => {
      const body = Object.assign(new Blob(["half"]), { stream: () => new ReadableStream({ start: (to) => { to.enqueue(Buffer.from("h")); } }) });
      ask(`${RELAY_ORIGIN}${path}`, { method, body, signal: AbortSignal.timeout(20_000) }).catch(() => {});
    };
    stalled("PUT", "/api/linked-servers/file?id=a");
    stalled("POST", "/api/linked-servers/sync");
    stalled("PUT", "/api/linked-servers/sync");
    await until(() => cut.length === 2, "the stalled requests");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(cut.sort()).toEqual(["POST /api/linked-servers/sync", "PUT /api/linked-servers/sync"]);
  });

  it("end when they are aborted, and refuse a redirect", async () => {
    const relay = await fakeRelay();
    const descriptor = await host(relay, async (_id, req, res) => {
      if (req.url === "/moved") return void res.writeHead(302, { location: "https://example.com/" }).end();
      if (req.url === "/half") return void res.writeHead(200).write("half");
    });
    const { fetch: ask } = route(relay, descriptor);
    await expect(ask(`${RELAY_ORIGIN}/moved`, { redirect: "error" })).rejects.toThrow(/redirect/u);
    await expect(ask(`${RELAY_ORIGIN}/never`, { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({ name: "TimeoutError" });
    const stop = new AbortController(), half = await ask(`${RELAY_ORIGIN}/half`, { signal: stop.signal });
    stop.abort();
    await expect(half.text()).rejects.toThrow();
  });

  it("fail when the other side switches protocols, at the join, at an exchange and at a removal", async () => {
    const relay = await fakeRelay(), code = "C".repeat(43), token = `lsk_${"T".repeat(43)}`;
    let joins = false, switched = 0;
    const descriptor = await host(relay, async (_id, req, res) => {
      req.resume();
      if (req.url === "/api/linked-servers/accept" && joins) return void res.writeHead(200, JSON_TYPE).end(JSON.stringify({ token, place: { id: "far", name: "Far" } }));
      switched += 1;
      req.socket.write("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: other\r\n\r\n");
    }, [["invite", code], ["link", token]]);
    const branch = links("branch", relay), text = encodeInvite({ name: "Far", code, e2e: descriptor });
    await expect(branch.made.join(text, CLI)).rejects.toMatchObject({ status: 502 });
    expect(switched).toBe(1);
    joins = true;
    await branch.made.join(text, CLI);
    await until(() => switched >= 4, "the exchange tried again");
    expect(branch.view()?.state).toBe("offline");
    expect(await branch.made.remove(branch.view()!.id, CLI)).toBe(true);
    expect(branch.rows.at(-1)?.action).toBe("linked-server.remove");
  }, 15_000);

  it("give up an answer whose body stops coming, and not one that a slow reader has yet to read", async () => {
    const relay = await fakeRelay(), whole = randomBytes(1_000_000);
    const descriptor = await host(relay, async (_id, req, res) => { if (req.url === "/whole") res.end(whole); else res.writeHead(200).write("half"); });
    const made = createRelayRoute({ descriptor, kind: "link", secret: () => SECRET, allowLoopback: true, baseUrl: () => relay.url, bodyIdleMs: 150 });
    cleanup.push(() => made.close());
    await expect((await made.fetch(`${RELAY_ORIGIN}/half`)).text()).rejects.toThrow(/stopped coming/u);
    const slow = await made.fetch(`${RELAY_ORIGIN}/whole`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(Buffer.from(await slow.arrayBuffer()).equals(whole)).toBe(true);
  });

  it("wait after a relay that is busy, as it asks, and dial no node in between", async () => {
    let dials = 0, code = 4503;
    const busy = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((resolve) => busy.once("listening", resolve));
    cleanup.push(() => new Promise((resolve) => busy.close(resolve)));
    busy.on("connection", (socket) => { dials += 1; socket.close(code, code === 4503 ? JSON.stringify({ retryInMs: 400 }) : ""); });
    const descriptor: RelayDescriptor = { v: 1, k: b64u(generateKeyPair().publicKey), h: b64u(randomBytes(16)), r: [NODE, "relay2.seira.bot"] };
    const { fetch: ask } = createRelayRoute({ descriptor, kind: "link", secret: () => SECRET, allowLoopback: true, baseUrl: () => `ws://127.0.0.1:${(busy.address() as AddressInfo).port}` });
    await expect(ask(RELAY_ORIGIN)).rejects.toMatchObject({ code: 4503 });
    expect(dials).toBe(2);
    await expect(ask(RELAY_ORIGIN)).rejects.toThrow(/asked this server to wait/u);
    expect(dials).toBe(2);
    code = 4429;
    await new Promise((resolve) => setTimeout(resolve, 450));
    await expect(ask(RELAY_ORIGIN)).rejects.toMatchObject({ code: 4429 });
    await new Promise((resolve) => setTimeout(resolve, 450));
    await expect(ask(RELAY_ORIGIN)).rejects.toThrow(/asked this server to wait/u);
  });

  it("dial a node only at public addresses, and never over plain http", async () => {
    const descriptor: RelayDescriptor = { v: 1, k: b64u(generateKeyPair().publicKey), h: b64u(randomBytes(16)), r: [NODE] };
    const at = (options: Partial<Parameters<typeof createRelayRoute>[0]>) => createRelayRoute({ descriptor, kind: "link", secret: () => SECRET, allowLoopback: false, ...options }).fetch(RELAY_ORIGIN);
    for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254"]) {
      const asked: string[] = [];
      await expect(at({ lookup: async (name) => { asked.push(name); return [{ address: "93.184.216.34", family: 4 }, { address, family: 4 }]; } })).rejects.toMatchObject({ name: "LinkedServerDestinationError" });
      expect(asked).toEqual([NODE]);
    }
    await expect(at({ baseUrl: () => "ws://127.0.0.1:9" })).rejects.toThrow(/TLS/u);
  });

  it("connect to the address that was checked, with one lookup, and check TLS against the node's name", async (test) => {
    const made = makeTestTls(tempDir("tls"));
    if (!made) return test.skip();
    let upgrades = 0;
    const names: unknown[] = [];
    const server = createTlsServer({ key: made.key, cert: made.cert });
    server.on("upgrade", (req, socket) => { upgrades += 1; names.push((req.socket as unknown as { servername?: string }).servername); socket.end("HTTP/1.1 503 Busy\r\n\r\n"); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
    const { port } = server.address() as AddressInfo;
    const descriptor: RelayDescriptor = { v: 1, k: b64u(generateKeyPair().publicKey), h: b64u(randomBytes(16)), r: [NODE] };
    let lookups = 0;
    // A second lookup would lead away from the server under test.
    const lookup = async () => { lookups += 1; return [{ address: lookups === 1 ? "127.0.0.1" : "127.0.0.2", family: 4 }]; };
    const ask = (name: string, ca?: string) => { lookups = 0; return createRelayRoute({ descriptor, kind: "link", secret: () => SECRET, allowLoopback: true, lookup, baseUrl: () => `wss://${name}:${port}`, ...(ca ? { ca } : {}) }).fetch(RELAY_ORIGIN).catch(() => {}); };
    await ask(TEST_TLS_HOST, made.cert);
    expect([upgrades, lookups]).toEqual([1, 1]);
    expect(names).toEqual([TEST_TLS_HOST]);
    // The certificate does not name this node, or no one here vouches for it.
    await ask(NODE, made.cert);
    await ask(TEST_TLS_HOST);
    expect([upgrades, lookups]).toEqual([1, 1]);
  });
});

it("keeps a link whose saved relay route cannot be used, offline and undialed, beside the links that work", async () => {
  const dir = tempDir("record"), relay = await fakeRelay(), asked: string[] = [];
  const link = { place: { id: "far", name: "Far" }, exposed: [], cap: "ask" as const, createdAt: 1 };
  const route = { v: 2, k: "later", h: "later", r: ["elsewhere.example"] };
  const invite = { hash: hashSecret("code"), expiresAt: Date.now() + INVITE_TTL_MS };
  writeLinks(dir, { v: 1, invites: [invite], links: [{ ...link, id: "0123456789abcdef", role: "joiner", relay: route }, { ...link, id: "fedcba9876543210", role: "inviter", tokenHash: hashSecret("lsk_x") }] });
  mkdirSync(join(dir, "linked-servers", "0123456789abcdef"), { recursive: true });
  const side = links("branch", relay, { dataDir: dir, fetch: (async (input: unknown) => { asked.push(String(input)); throw new Error("offline"); }) as typeof fetch });
  side.made.instances().find((one) => one.id === "0123456789abcdef")!.link.turnOn({ self: { id: "branch", name: "Branch" }, origin: RELAY_ORIGIN, token: "lsk_y", peer: link.place });
  side.made.start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(side.made.list()).toMatchObject([{ id: "0123456789abcdef", state: "offline", route: "relay" }, { id: "fedcba9876543210" }]);
  expect([asked, relay.closes, relay.hosts.size]).toEqual([[], [], 0]);
  side.made.update("fedcba9876543210", { cap: "edits" }, CLI);
  expect(readLinks(dir)).toMatchObject({ invites: [invite], links: [{ relay: route }, { cap: "edits" }] });
  expect(await side.made.remove("0123456789abcdef", CLI)).toBe(true);
  expect(readLinks(dir).links.map((one) => one.id)).toEqual(["fedcba9876543210"]);
});

it("finishes a removal when the other side never answers", async () => {
  const dir = tempDir("silent"), relay = await fakeRelay(), id = "0123456789abcdef";
  writeLinks(dir, { v: 1, invites: [], links: [{ id, role: "joiner", place: { id: "far", name: "Far" }, exposed: [], cap: "ask", createdAt: 1 }] });
  const side = links("branch", relay, { dataDir: dir, timing: { tellMs: 100 }, fetch: (() => new Promise(() => {})) as typeof fetch });
  side.made.instances()[0]!.link.turnOn({ self: { id: "branch", name: "Branch" }, origin: "https://far.example", token: "lsk_y", peer: { id: "far", name: "Far" } });
  side.made.start();
  expect(await side.made.remove(id, CLI)).toBe(true);
  expect(existsSync(join(dir, "linked-servers", id))).toBe(false);
  expect(side.rows.map((row) => row.action)).toEqual(["linked-server.remove"]);
}, 5_000);

describe("a new credential for a link through Seira Relay", () => {
  const tokenOf = (branch: ReturnType<typeof links>) => branch.made.instances()[0]!.link.dial()!.token;
  const recordOf = (side: { dataDir: string }) => readLinks(side.dataDir).links[0]!;
  const renewals = (side: { rows: Array<Omit<AdminActionRow, "at">> }) => side.rows.filter((row) => row.action.startsWith("linked-server.renew")).map((row) => [row.action, row.actor?.kind, row.after?.used]);
  const askAs = async (session: E2ESession<never>, token: string, level: string, fresh = false) => {
    const answer = await http(session, "POST", "/api/linked-servers/sync", { token, body: JSON.stringify({ ack: 0, frames: [], wait: 0, fresh }), headers: { ...JSON_TYPE, "x-seira-bot-link": level } });
    return { status: answer.status, refresh: answer.status === 200 ? (jsonOf(answer) as { refresh?: { token?: string; h?: string; r?: string[] } }).refresh : undefined };
  };
  async function joined(relay: FakeRelay, head: Inviter, more: Parameters<typeof links>[2] = {}) {
    const branch = links("branch", relay, more);
    await branch.made.join(head.invite().text, CLI);
    await until(() => branch.view()?.state === "online" && head.view()?.state === "online", "both online");
    return branch;
  }

  it("crosses in a live session on an admin's request while a hand-off runs, which goes on and runs once", async () => {
    let release = () => {}, runs = 0;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const relay = await fakeRelay(), head = await inviter(relay, { run: async () => { runs += 1; await gate; return { ok: true, text: "the answer" }; } });
    const branch = await joined(relay, head, { run: async () => ({ ok: true, text: "" }) }), old = tokenOf(branch), link = head.view()!;
    head.made.update(link.id, { exposed: [head.bot.id] }, CLI);
    const far = (await until(() => branch.view()!.bots[0], "the exposed bot")).id, address = { botId: branch.bot.id, threadId: "chat" }, work = branch.coordinator();
    work.beginTurn({ id: "turn", address, brief: "Ask", level: "full", origin: { kind: "user", request: "Ask" } });
    const { node } = work.enqueue(address, "turn", undefined, { botId: far, threadId: far }, "Do it", {});
    await until(() => runs === 1, "the work at the other side");

    const states = new Set<string>(), watch = setInterval(() => { states.add(branch.view()!.state); }, 2);
    cleanup.push(() => clearInterval(watch));
    expect(head.made.renew(link.id, CLI)).toMatchObject({ id: link.id });
    await until(() => recordOf(head).renewedAt !== undefined, "the new credential in use");
    const next = tokenOf(branch);
    expect(next).not.toBe(old);
    expect(recordOf(head)).toMatchObject({ tokenHash: hashSecret(next) });
    expect(recordOf(head).nextHash).toBeUndefined();
    expect(readFileSync(join(head.dataDir, "linked-servers", "links.json"), "utf8")).not.toMatch(/lsk_/u);
    await until(() => head.admitted("link", next) && !head.admitted("link", old), "only the new value in the admission set", 15_000);
    release();
    await until(() => work.node(node.id)?.result === "the answer", "the result");
    expect([runs, [...states]]).toEqual([1, ["online"]]);
    expect(renewals(head)).toEqual([["linked-server.renew", "cli", undefined], ["linked-server.renewed", "worker", true]]);
    expect(head.failed).toEqual([]);
  }, 40_000);

  it("comes every 90 days, for one link at a time", async () => {
    let skew = 0;
    const relay = await fakeRelay(), head = await inviter(relay, { now: () => Date.now() + skew }), a = await linked(relay, head, "a"), b = await linked(relay, head, "b");
    // The link counts as in use only while its joiner comes back within 30 days.
    for (let day = 0; day < 89; day += 20) { skew = day * 86_400_000; for (const one of [a, b]) expect((await askAs(one.session, one.token, "3")).refresh?.token).toBeUndefined(); }
    skew = 90 * 86_400_000;
    const first = (await askAs(a.session, a.token, "3")).refresh!.token!;
    expect(first).toMatch(/^lsk_/u);
    expect((await askAs(b.session, b.token, "3")).refresh?.token).toBeUndefined();
    // Until it is used, each answer has it, and the old one still works.
    expect((await askAs(a.session, a.token, "3")).refresh?.token).toBe(first);
    const session = await until(() => openAs(relay, head, a.e2e, "link", first).catch(() => null), "a session with the new credential");
    expect(await sync(session, first)).toBe(200);
    expect(await sync(session, a.token)).toBe(401);
    expect((await askAs(session, first, "3")).refresh?.token).toBeUndefined();
    expect((await askAs(b.session, b.token, "3")).refresh?.token).toMatch(/^lsk_/u);
  }, 40_000);

  it("ends the old one after the window, also for a joiner that never took the new one", async () => {
    const relay = await fakeRelay(), head = await inviter(relay, { timing: { renewMs: 800 } }), away = await linked(relay, head, "away");
    head.made.renew(away.id, CLI);
    const { refresh } = await askAs(away.session, away.token, "3");
    expect(head.admitted("link", away.token)).toBe(true);
    await away.session.closed;
    expect(away.session.removed).toBe(false);
    await until(() => !head.admitted("link", away.token), "the old value out of the admission set");
    await expect(openAs(relay, head, away.e2e, "link", away.token)).rejects.toMatchObject({ code: 4404 });
    expect(renewals(head).at(-1)).toEqual(["linked-server.renewed", "worker", false]);
    // One that had stored it comes back with it at any time.
    expect(await sync(await openAs(relay, head, away.e2e, "link", refresh!.token!), refresh!.token!)).toBe(200);
  }, 30_000);

  it("ends the sessions that the old one opened once the window is over, though the new one is in use", async () => {
    const relay = await fakeRelay(), head = await inviter(relay, { timing: { renewMs: 5_000 } }), link = await linked(relay, head);
    head.made.renew(link.id, CLI);
    const token = (await askAs(link.session, link.token, "3")).refresh!.token!;
    const session = await until(() => openAs(relay, head, link.e2e, "link", token).catch(() => null), "a session with the new credential");
    expect(await sync(session, token)).toBe(200);
    expect(link.session.state).toBe("open");
    await expect(openAs(relay, head, link.e2e, "link", link.token)).rejects.toMatchObject({ code: expect.toBeOneOf([4001, 4404]) });
    // What still comes in the older session is refused, and does not lock the link out.
    for (let n = 0; n < 6; n += 1) expect(await sync(link.session, n % 2 ? "lsk_wrong" : link.token)).toBe(401);
    expect(await sync(session, token)).toBe(200);
    await link.session.closed;
    expect([session.state, await sync(session, token)]).toEqual(["open", 200]);
  }, 30_000);

  it("gives a second change its whole window when the first one's is not over", async () => {
    const relay = await fakeRelay(), head = await inviter(relay, { timing: { renewMs: 5_000 } }), link = await linked(relay, head);
    head.made.renew(link.id, CLI);
    const first = (await askAs(link.session, link.token, "3")).refresh!.token!, began = Date.now();
    const session = await until(() => openAs(relay, head, link.e2e, "link", first).catch(() => null), "a session with the new credential");
    expect(await sync(session, first)).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 3_000 - (Date.now() - began)));
    head.made.renew(link.id, CLI);
    const second = (await askAs(session, first, "3")).refresh!.token!;
    await link.session.closed;
    expect(session.state).toBe("open");
    expect((await askAs(session, first, "3")).refresh?.token).toBe(second);
    expect(recordOf(head)).toMatchObject({ tokenHash: hashSecret(first), nextHash: hashSecret(second) });
    await session.closed;
    expect(Date.now() - began).toBeGreaterThan(7_500);
  }, 30_000);

  it("waits for a joiner that can read it, and for room on the relay", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), link = await linked(relay, head);
    head.made.renew(link.id, CLI);
    expect(await askAs(link.session, link.token, "2", true)).toEqual({ status: 200, refresh: undefined });
    const host = { room: 0 }, attached: Parameters<LinkGuests["attach"]>[0] = { descriptor: () => link.e2e, room: () => host.room, added: () => {}, dropped: () => {}, outdated: () => {}, removed: () => {} };
    head.made.relayGuests.attach(attached);
    expect((await askAs(link.session, link.token, "3")).refresh?.token).toBeUndefined();
    expect(recordOf(head)).toMatchObject({ renew: true, tokenHash: hashSecret(link.token) });
    host.room = 1;
    expect((await askAs(link.session, link.token, "3")).refresh?.token).toMatch(/^lsk_/u);
  }, 30_000);

  it("is made again after a restart that lost it, and works on after one that did not", async () => {
    const relay = await fakeRelay(), before = await inviter(relay), link = await linked(relay, before);
    before.made.renew(link.id, CLI);
    const lost = (await askAs(link.session, link.token, "3")).refresh!.token!;
    before.phoneRelay.stop();
    before.close();
    const dataDir = tempDir("again");
    for (const kept of ["linked-servers", PHONE_RELAY_KEY_FILE]) cpSync(join(before.dataDir, kept), join(dataDir, kept), { recursive: true });
    const head = await inviter(relay, { dataDir }, before.hostId);
    await until(() => head.admitted("link", lost) && head.admitted("link", link.token), "both values");
    const session = await openAs(relay, head, link.e2e, "link", link.token), again = (await askAs(session, link.token, "3")).refresh!.token!;
    expect(again).not.toBe(lost);
    await until(() => head.admitted("link", again), "the newer value");
    expect(await sync(await openAs(relay, head, link.e2e, "link", again), again)).toBe(200);
    expect(recordOf(head)).toMatchObject({ tokenHash: hashSecret(again) });
  }, 30_000);

  it("is only for a relayed link whose invite was made here", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = await joined(relay, head);
    expect(head.made.renew("0123456789abcdef", CLI)).toBeNull();
    expect(() => branch.made.renew(branch.view()!.id, CLI)).toThrow(/whose invite was made here/u);
    expect(branch.rows.map((row) => row.action)).toEqual(["linked-server.join"]);
    const route = async (side: typeof branch.made, scopes: string[]) => {
      const answers: Array<{ status: number; body: unknown }> = [], path = `/api/linked-servers/${side.list()[0]!.id}/token`;
      await createLinkedServerRoutes({ manager: side, knownBot: () => true, actor: () => CLI })({ req: { resume: () => {} }, res: { setHeader: () => {} }, path, method: "POST", auth: { kind: "session", scopes }, json: (_res: unknown, status: number, body: unknown) => { answers.push({ status, body }); } } as unknown as RouteContext);
      return answers[0];
    };
    expect(await route(head.made, ["client"])).toMatchObject({ status: 403 });
    expect(recordOf(head).renew).toBeUndefined();
    expect(await route(branch.made, ["admin"])).toMatchObject({ status: 409 });
    expect(await route(head.made, ["admin"])).toMatchObject({ status: 200, body: { server: { route: "relay" } } });
  }, 30_000);

  it("follows the inviter to another relay host that it named inside a session", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = await joined(relay, head), id = branch.view()!.id;
    const { k } = relayDescriptor(recordOf(branch).relay)!, hostId = randomBytes(16);
    head.moveTo({ hostId, nodes: [NODE, "relay2.seira.bot"] });
    await until(() => relayDescriptor(recordOf(branch).relay)?.h === b64u(hostId), "the new route on record");
    expect(recordOf(branch).relay).toEqual({ v: 1, k, h: b64u(hostId), r: [NODE, "relay2.seira.bot"] });
    await until(() => (relay.hosts.get(b64u(hostId))?.sessions.size ?? 0) > 0, "a session at the new host");
    await until(() => branch.view()?.state === "online" && head.view()?.state === "online", "both online");
    branch.close();
    const again = links("branch", relay, { dataDir: branch.dataDir });
    again.made.start();
    await until(() => again.view()?.state === "online", "online after a restart");
    expect(again.view()?.id).toBe(id);
  }, 40_000);

  it("changes nothing when the other side sends a credential, a key or a route that breaks the rules", async () => {
    const relay = await fakeRelay(), head = await inviter(relay), branch = await joined(relay, head), kept = recordOf(branch).relay, token = tokenOf(branch);
    const real = head.made.relayGuests.serve;
    const said: unknown[] = [{ token: "slt_x" }, { h: "AAAA", r: [NODE] }, { h: b64u(randomBytes(16)), r: ["relay1.example.com"] }, { h: b64u(randomBytes(16)) }, "x", [], { k: b64u(generateKeyPair().publicKey) }];
    let sent = 0;
    head.made.relayGuests.serve = async (guest, req, res) => {
      const end = res.end.bind(res);
      if (sent < said.length) res.end = ((text: string) => {
        const body = Buffer.from(JSON.stringify({ ...(JSON.parse(String(text)) as object), refresh: said[sent++] }));
        return end(body);
      }) as typeof res.end;
      const head = res.writeHead.bind(res);
      res.writeHead = ((status: number, headers: Record<string, string>) => { const { "content-length": _length, ...rest } = headers ?? {}; return head(status, rest); }) as typeof res.writeHead;
      return real(guest, req, res);
    };
    await until(() => sent === said.length, "every answer");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect([recordOf(branch).relay, tokenOf(branch), branch.view()?.state]).toEqual([kept, token, "online"]);
  }, 30_000);

  it("is not read from an answer over https", async () => {
    const dir = tempDir("https"), relay = await fakeRelay(), id = "0123456789abcdef";
    writeLinks(dir, { v: 1, invites: [], links: [{ id, role: "joiner", place: { id: "far", name: "Far" }, exposed: [], cap: "ask", createdAt: 1 }] });
    let asked = 0;
    const refresh = { token: `lsk_${"N".repeat(43)}`, h: b64u(randomBytes(16)), r: [NODE] };
    const side = links("branch", relay, { dataDir: dir, fetch: (async () => { asked += 1; return Response.json({ session: "s", frames: [], refresh }); }) as typeof fetch });
    side.made.instances()[0]!.link.turnOn({ self: { id: "branch", name: "Branch" }, origin: "https://far.example", token: "lsk_y", peer: { id: "far", name: "Far" } });
    side.made.start();
    await until(() => asked > 2, "a few answers");
    expect([tokenOf(side), recordOf(side).relay]).toEqual(["lsk_y", undefined]);
  });
});
