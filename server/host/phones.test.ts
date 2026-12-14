// Where the person is comes from where the turn came from, never from asking them: a send one of the owner's phones made
// is the phone's, the person at the computer works the usual way, and a run nobody typed is unattended. Shared servers
// and other people's sessions get no phone.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { CloudLendingTurn } from "../cloud-lending.ts";
import { personKey } from "../person-key.ts";
import { requestTypedLine, requestWorkOrigin } from "../peer-provenance.ts";
import { PHONE_PLACE_PROMPT } from "../phones/instructions.ts";
import { inFlightCardAnswerer } from "../phones/owner.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createPhones, type PhonesDeps } from "./phones.ts";

const THREAD = "thread-1";
const TURN = { botId: "chief", threadId: THREAD, generation: "gen-1" };
const PHONE_SESSION = { id: "phone-session", label: "Omkar's iPhone" } as SessionRecord;
const DESK_SESSION = { id: "desk-session", label: "Laptop" } as SessionRecord;
const session = (record: SessionRecord): RequestAuth => ({ kind: "session", session: record, via: "bearer", scopes: ["admin", "client"] });
const loopback: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const chief = { id: "chief", name: "Seira", color: "teal", chiefOfStaff: true } as BotRecord;

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

function world(overrides: Partial<PhonesDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-phones-host-"));
  dirs.push(dir);
  // The owner's iPhone, paired as a session, allowing Calendar.
  writeFileSync(join(dir, "phones.json"), JSON.stringify({ version: 1, phones: [{
    key: `session:${PHONE_SESSION.id}`, owner: "owner", registeredAt: 1, seen: Date.now(), lastUsedAt: null,
    registration: { installId: "install-0001", name: "Omkar's iPhone", platform: "ios", appVersion: "1.6.0", timeZone: "Asia/Kolkata", capabilities: { calendar: "full" } },
  }] }));
  const lines: Array<{ id: string; role: string; sendId?: string; sender?: { id: string }; card?: { requestId: string; answered?: string; answeredBy?: { kind: string; person?: string } } }> = [];
  const answerers = new Map<string, string | undefined>();
  const inFlight = new Set<string>();
  const requests = new Map<string, { messageId?: string; automation?: unknown; origin?: { kind: string }; typedLine?: true; stopped?: boolean }>();
  const phones = createPhones({
    dataDir: dir, shared: false, cloudHome: false, cloudOwnerKey: null, loopbackTrust: "owner", sharedMembership: () => false,
    guestsMayWrite: () => false,
    cardAnsweredLocally: (card) => card.answeredBy ? card.answeredBy.kind === "loopback" : card.requestId !== undefined && inFlight.has(card.requestId),
    store: { messagesFor: () => lines, bot: () => chief, groupByThread: () => undefined, appendMessage: () => {} } as unknown as PhonesDeps["store"],
    sessions: { list: () => [], isLive: () => true, onSessionRevoked: () => () => {} }, routines: () => null, ownerOrAdmin: (auth) => auth.scopes.includes("admin"), cloudOwnerSession: () => false,
    cloudLendingRefusal: () => null,
    cloudLendingTurn: () => ({ thread: lines, request: { ...requests.get(THREAD), generations: new Set([TURN.generation]) }, generation: TURN.generation, starters: [], reportsFromOthers: false,
      ownerPerson: () => true, cardAnswerer: (card: { requestId?: string }) => (card.requestId ? answerers.get(card.requestId) : undefined), routineRun: () => null }) as unknown as CloudLendingTurn,
    originIsUser: () => true, request: (threadId) => requests.get(threadId), nudge: () => {}, mint: () => "turn-token",
    harnessUrl: "http://127.0.0.1:1", active: () => true,
    ...overrides,
  });
  /** A person's line in the thread and the direct request it starts. */
  const send = (sendId: string, request: { automation?: unknown; origin?: { kind: string }; typedLine?: true } = { origin: { kind: "user" }, typedLine: true }, sender?: string) => {
    const id = `line-${lines.length + 1}`;
    lines.push({ id, role: "user", sendId, ...(sender ? { sender: { id: sender } } : {}) });
    requests.set(THREAD, { messageId: id, ...request });
  };
  /** A card the bot showed after the request line, answered: by `who` (a person key; none: the owner at this machine). */
  const answeredCard = (requestId: string, answered: { by?: string; inFlight?: boolean }) => {
    lines.push({ id: `card-${requestId}`, role: "bot", card: { requestId, answered: "yes", ...(answered.inFlight ? {} : { answeredBy: answered.by ? { kind: "session", person: answered.by } : { kind: "loopback" } }) } });
    if (answered.by) answerers.set(requestId, answered.by);
    if (answered.inFlight) inFlight.add(requestId);
  };
  return { phones, send, answeredCard, lines };
}

describe("where the person is", () => {
  it("a send from the owner's phone is the phone's; the same words typed at the computer stay at the computer", () => {
    const { phones, send } = world();
    // The phone's send: its id was noted when the phone made it.
    send(phones.sendIdFor(session(PHONE_SESSION)));
    expect(phones.place(THREAD, true)).toBe("phone");
    // At the computer (this machine, or a paired laptop that is no phone): the usual way, never the phone's place.
    send(phones.sendIdFor(loopback));
    expect(phones.place(THREAD, true)).toBe("computer");
    send(phones.sendIdFor(session(DESK_SESSION)));
    expect(phones.place(THREAD, true)).toBe("computer");
    // A send id the computer chose itself is not the phone's, though a phone made one before.
    send("desk-send-000000000001");
    expect(phones.place(THREAD, true)).toBe("computer");
    phones.noteSend("phone-send-00000000001");
    send("phone-send-00000000001");
    expect(phones.place(THREAD, true)).toBe("phone");
  });

  it("a turn nobody typed is unattended, whatever line it answers", () => {
    const { phones, send } = world();
    send("desk-send-000000000002", { automation: { routineId: "r1" }, origin: { kind: "user" } });
    expect(phones.place(THREAD, true)).toBe("unattended");
    send("desk-send-000000000003", { origin: { kind: "outside" } });
    expect(phones.place(THREAD, true)).toBe("unattended");
    send("desk-send-000000000004");
    expect(phones.place(THREAD, false)).toBe("unattended");
    expect(phones.place("no-such-thread", true)).toBe("unattended");
  });

  it("a mounted turn is told where the person is, and no place asks them to choose", () => {
    const { phones, send } = world();
    send(phones.sendIdFor(loopback));
    for (const place of ["phone", "computer", "unattended"] as const) {
      const [device, where] = phones.promptParts(chief, { mounted: true, offered: true, turn: TURN, place });
      expect(device).toMatchObject({ id: "device", label: "Phone", text: expect.stringContaining("Omkar's iPhone is an iPhone; this bot may use: Calendar.") });
      expect(where).toEqual({ id: "device-place", label: "Where the person is", text: PHONE_PLACE_PROMPT[place] });
    }
    for (const text of Object.values(PHONE_PLACE_PROMPT)) {
      expect(text).not.toMatch(/here or on (their|your) phone|ask (once|them|the person|whether)|\?/iu);
    }
    expect(PHONE_PLACE_PROMPT.computer).toContain("only when they name the phone; otherwise do it here.");
    expect(PHONE_PLACE_PROMPT.phone).toContain("do it on the phone with the PHONE tools");
    // Unmounted: why the owner's phone is not here, and no place at all.
    expect(phones.promptParts(chief, { mounted: false, offered: true, turn: TURN, place: "phone" })).toEqual([
      { id: "device", label: "Phone", text: expect.stringContaining("Paired: Omkar's iPhone.") },
    ]);
    expect(phones.promptParts(chief, { mounted: false, offered: false, turn: TURN, place: "phone" })).toEqual([{ id: "device", label: "Phone", text: "" }]);
  });
});

describe("whose phones", () => {
  it("only the owner's own requests and turns reach the desktop owner's phones", () => {
    const { phones, send } = world();
    expect(phones.fromPhone(session(PHONE_SESSION))).toBe(true);
    expect(phones.fromPhone(session(DESK_SESSION))).toBe(false);
    expect(phones.fromPhone(loopback)).toBe(false);
    // No request this turn can prove: no phone.
    expect(phones.turnOwner(TURN)).toBeNull();
    send(phones.sendIdFor(loopback));
    expect(phones.turnOwner(TURN)).toBe("owner");
    expect(phones.integration(chief, TURN)).toMatchObject({ env: { SEIRA_MCP_TOKEN_DEVICE: "turn-token", SEIRA_HARNESS_URL: "http://127.0.0.1:1" } });
    // A line from a person who holds no admin session here is not the owner's, nor is anything after it.
    send("guest-send-0000000001", { origin: { kind: "user" } }, "p_guest");
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.integration(chief, TURN)).toBeNull();
  });

  it("a Team Cloud or hosted workspace, a server several people sign in to, and a service-trust machine get no phone", () => {
    for (const overrides of [{ shared: true }, { sharedMembership: () => true }, { loopbackTrust: "service" as const }]) {
      const { phones, send } = world(overrides);
      send(phones.sendIdFor(loopback));
      expect(phones.fromPhone(session(PHONE_SESSION))).toBe(true);
      expect(phones.turnOwner(TURN)).toBeNull();
      expect(phones.integration(chief, TURN)).toBeNull();
      expect(phones.previewParts(chief, true)).toEqual([]);
      expect(phones.promptParts(chief, { mounted: false, offered: true, turn: TURN, place: "computer" })).toEqual([{ id: "device", label: "Phone", text: "" }]);
    }
  });

  it("on a Cloud home only the owner's session holds a phone, and only a turn the lent Mac would allow reaches it", () => {
    let refusal: string | null = null;
    const { phones } = world({ cloudHome: true, cloudOwnerKey: "owner", cloudOwnerSession: (auth) => auth.kind === "session" && auth.session.id === PHONE_SESSION.id, cloudLendingRefusal: () => refusal });
    expect(phones.turnOwner(TURN)).toBe("owner");
    refusal = "someone-else";
    expect(phones.turnOwner(TURN)).toBeNull();
    expect(phones.integration(chief, TURN)).toBeNull();
  });
});

describe("settingsAsker", () => {
  const ADMIN_SESSION = { id: "admin-session", label: "Laptop", scopes: ["admin", "client"] } as SessionRecord;
  const adminSessions = { list: () => [ADMIN_SESSION], isLive: () => true, onSessionRevoked: () => () => {} };

  it("AC-17 is clean for the owner's own request on a server one person uses", () => {
    const { phones, send } = world();
    send(phones.sendIdFor(loopback));
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "clean" });
  });

  it("AC-17 asks for a tap when several people sign in, though an admin's own request is clean", () => {
    const { phones, send } = world({ sharedMembership: () => true, sessions: adminSessions });
    send("desk-send-000000000010", { origin: { kind: "user" } }, personKey(ADMIN_SESSION));
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "confirm", why: "shared" });
  });

  it("AC-17 asks for a tap when this machine's requests are a service's, with an admin's own request", () => {
    const { phones, send } = world({ loopbackTrust: "service", sessions: adminSessions });
    send("desk-send-000000000011", { origin: { kind: "user" } }, personKey(ADMIN_SESSION));
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "confirm", why: "shared" });
  });

  it("AC-17 does not count a request from this machine as the owner's when it is a service's", () => {
    const { phones, send } = world({ loopbackTrust: "service" });
    send(phones.sendIdFor(loopback));
    expect(phones.settingsAsker(TURN).kind).not.toBe("clean");
  });

  it("AC-17 refuses with the shared code on a Team Cloud or hosted workspace", () => {
    const { phones, send } = world({ shared: true });
    send(phones.sendIdFor(loopback));
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "refused", code: "shared" });
  });

  it("AC-17 reads the lent Mac's test on a Cloud home: clean, a tap for someone else's history, a refusal otherwise", () => {
    let refusal: string | null = null;
    const { phones } = world({ cloudHome: true, cloudOwnerKey: "owner", cloudLendingRefusal: () => refusal });
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "clean" });
    refusal = "someone-else";
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "confirm", why: "history" });
    refusal = "unproven";
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "refused", code: "unproven" });
    refusal = "not-owner";
    expect(phones.settingsAsker(TURN)).toEqual({ kind: "refused", code: "not-owner" });
  });

  it("#1050 counts only a line a person typed as the owner's typed turn", () => {
    const { phones, send } = world();
    send("desk-send-000000000020");
    expect(phones.ownerTypedTurn(TURN)).toBe(true);
    send("desk-send-000000000021", { automation: { routineId: "r1" }, origin: { kind: "user" }, typedLine: true });
    expect(phones.ownerTypedTurn(TURN)).toBe(false);
  });

  it("#1050 does not count a turn whose work did not come from the user", () => {
    const { phones, send } = world();
    send("desk-send-000000000022", { origin: { kind: "user" } });
    expect(phones.ownerTypedTurn(TURN)).toBe(false);
  });

  it("#1050 judges the owner's typed line in a guest-driven conversation, whose origin is stamped outside, from the record the harness keeps", () => {
    const line = { role: "user", kind: "text", text: "Use face.png as your picture." } as never;
    const guestRecord = {
      origin: requestWorkOrigin({ guest: true, line }),
      ...(requestTypedLine({ line }) ? { typedLine: true as const } : {}),
    };
    expect(guestRecord.origin.kind, "a guest-driven conversation stamps every request as outside").not.toBe("user");
    const { phones, send } = world({ originIsUser: () => guestRecord.origin.kind === "user" });
    send("desk-send-000000000023", guestRecord);
    expect(phones.ownerTypedTurn(TURN)).toBe(true);
    expect(phones.settingsAsker(TURN).kind).not.toBe("refused");
    send("desk-send-000000000024", { ...guestRecord, automation: { routineId: "r1" } });
    expect(phones.ownerTypedTurn(TURN)).toBe(false);
    send("desk-send-000000000025", guestRecord, "a-member-of-the-shared-computer");
    expect(phones.settingsAsker(TURN).kind, "a member's own typed line is still judged by who wrote it").toBe("refused");
  });

  describe("a card answered in the owner's typed turn (a guest may write)", () => {
    const shared = { guestsMayWrite: () => true };

    it("does not count the turn once someone other than the asker answered a card", () => {
      const { phones, send, answeredCard } = world(shared);
      send("desk-send-000000000040", undefined, "the-owner");
      expect(phones.ownerTypedTurn(TURN)).toBe(true);
      answeredCard("card-1", { by: "a-guest" });
      expect(phones.ownerTypedTurn(TURN)).toBe(false);
      expect(phones.settingsAsker(TURN).kind).toBe("refused");
    });

    it("counts the answerer's key from the in-flight window, before the answer is written down", () => {
      const { phones, send, answeredCard } = world(shared);
      send("desk-send-000000000041", undefined, "the-owner");
      answeredCard("card-2", { by: "a-guest", inFlight: true });
      expect(phones.ownerTypedTurn(TURN)).toBe(false);
    });

    it("does not count a turn whose card was answered by nobody the records name", () => {
      const { phones, send, answeredCard, lines } = world(shared);
      send("desk-send-000000000042", undefined, "the-owner");
      answeredCard("card-3", { inFlight: true });
      lines[lines.length - 1]!.card = { requestId: "card-3", answered: "yes", answeredBy: { kind: "worker" } };
      expect(phones.ownerTypedTurn(TURN)).toBe(false);
    });

    it("does not count a service request's answer in flight on a Cloud home as the owner at this machine", () => {
      const serviceAnswerer = inFlightCardAnswerer({ kind: "loopback", scopes: ["client"], trust: "service" }, () => "unused");
      const { phones, send, answeredCard, lines } = world({
        ...shared, cloudHome: true, cloudOwnerKey: "owner",
        // The host's own reading: an answer with no person is the owner at this machine, in flight or written down.
        cardAnsweredLocally: (card) => (card.answeredBy ? card.answeredBy.kind === "loopback" : serviceAnswerer === undefined),
      });
      send("desk-send-000000000046", undefined, "the-owner");
      answeredCard("card-8", { by: serviceAnswerer, inFlight: true });
      expect(phones.ownerTypedTurn(TURN), "in flight").toBe(false);
      // Written down, the same answer is a worker's: the two states agree.
      lines[lines.length - 1]!.card = { requestId: "card-8", answered: "yes", answeredBy: { kind: "worker" } };
      expect(phones.ownerTypedTurn(TURN), "written down").toBe(false);
    });

    it("still counts the turn when the asker answered their own card", () => {
      const { phones, send, answeredCard } = world(shared);
      send("desk-send-000000000043", undefined, "the-owner");
      answeredCard("card-4", { by: "the-owner" });
      expect(phones.ownerTypedTurn(TURN)).toBe(true);
    });

    it("still counts the turn when the owner at this machine answered, written down or in flight", () => {
      const { phones, send, answeredCard } = world(shared);
      send("desk-send-000000000044");
      answeredCard("card-5", {});
      expect(phones.ownerTypedTurn(TURN)).toBe(true);
      answeredCard("card-6", { inFlight: true });
      expect(phones.ownerTypedTurn(TURN)).toBe(true);
    });

    it("changes nothing on a desktop nobody else writes on", () => {
      const { phones, send, answeredCard } = world();
      send("desk-send-000000000045", undefined, "the-owner");
      answeredCard("card-7", { by: "a-phone-session" });
      expect(phones.ownerTypedTurn(TURN)).toBe(true);
    });
  });

  it("does not count a turn that took in another line after it began", () => {
    const owner = { id: "line-1", role: "user" };
    const reply = { id: "line-2", role: "bot" };
    const steered = { id: "line-3", role: "user", steered: true, sender: { id: "a-guest" } };
    const thread: Array<Record<string, unknown>> = [owner, reply];
    const { phones } = world({
      store: { messagesFor: () => thread, bot: () => chief, groupByThread: () => undefined, appendMessage: () => {} } as unknown as PhonesDeps["store"],
      cloudLendingTurn: () => ({ thread, request: { messageId: "line-1", typedLine: true, generations: new Set([TURN.generation]) }, generation: TURN.generation }) as unknown as CloudLendingTurn,
    });
    expect(phones.ownerTypedTurn(TURN), "the owner's line and the bot's own reply still count").toBe(true);
    expect(phones.lineJoined(TURN)).toBe(false);
    thread.push(steered);
    expect(phones.ownerTypedTurn(TURN), "a line steered into the running turn ends it").toBe(false);
    expect(phones.lineJoined(TURN), "the refusal can say a line joined, not that a guest is here").toBe(true);
  });

  it.each([{ peerAsk: { botId: "b" } }, { relayed: true }])("#1050 does not count a bot's ask or a relayed line as typed", (extra) => {
    const line = { id: "line-1", role: "user", ...extra };
    const { phones } = world({
      store: { messagesFor: () => [line], bot: () => chief, groupByThread: () => undefined, appendMessage: () => {} } as unknown as PhonesDeps["store"],
      cloudLendingTurn: () => ({ thread: [line], request: { messageId: "line-1", generations: new Set([TURN.generation]) }, generation: TURN.generation }) as unknown as CloudLendingTurn,
    });
    expect(phones.ownerTypedTurn(TURN)).toBe(false);
  });
});
