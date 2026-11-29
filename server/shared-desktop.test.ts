import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { adminActivityFileFor, appendAdminAction, flushAdminActivity } from "./admin-activity.ts";
import { createVisibilityHost } from "./host/visibility-host.ts";
import { personKey } from "./person-key.ts";
import { resolveRequestAuth, type RequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import {
  createMemberTurns,
  desktopPeoplePlace,
  MEMBER_AUTOMATION_REFUSAL,
  MEMBER_BROWSER_REFUSAL,
  MEMBER_CARD_REFUSAL,
  memberAudiences,
  memberCardRefusal,
  memberRequestRefusal,
  sharedDesktopMember,
  sharedSignInRow,
} from "./shared-desktop.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const alice = personKey({ id: "", email: "alice@example.test" });
const bob = personKey({ id: "", email: "bob@example.test" });
const admin = personKey({ id: "", email: "admin@example.test" });
const starters = new Map([["t-alice", alice], ["t-alice-2", alice], ["t-bob", bob], ["t-admin", admin]]);
const starter = (threadId: string) => starters.get(threadId);

describe("who is a member of a shared desktop", () => {
  it("counts a signed-in session without the admin scope while sharing is on, and nobody else", () => {
    expect(sharedDesktopMember(true, { kind: "session", scopes: ["client"] })).toBe(true);
    expect(sharedDesktopMember(true, { kind: "session", scopes: ["admin", "client"] })).toBe(false);
    expect(sharedDesktopMember(true, { kind: "loopback", scopes: ["admin", "client"] })).toBe(false);
    expect(sharedDesktopMember(false, { kind: "session", scopes: ["client"] })).toBe(false);
  });

  it("AC-04 puts People on a server with a sign-in list while shared, else on the app's own computer", () => {
    expect(desktopPeoplePlace(true)).toBe("server");
    expect(desktopPeoplePlace(false)).toBe("desktop");
  });
});

describe("AC-08 a member never reaches the owner's browser", () => {
  const browserPaths = [
    ["GET", "/api/bots/seira/browser/live"],
    ["POST", "/api/bots/seira/browser/action"],
    ["GET", "/api/bots/seira/browser/stream"],
    ["POST", "/api/bots/seira/browser/upload"],
    ["GET", "/api/bots/seira/browser/download/file-1"],
    ["GET", "/api/bots/seira/sign-in-cards/card-1/save-login"],
    ["POST", "/api/bots/seira/sign-in-cards/card-1/save-login"],
  ] as const;

  it("refuses every view and every action of the browser to a member", () => {
    for (const [method, path] of browserPaths) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBe(MEMBER_BROWSER_REFUSAL);
  });

  it("refuses a member's new routine, workflow or room, and lets them read and chat", () => {
    for (const [method, path] of [
      ["POST", "/api/routines"], ["PATCH", "/api/routines/r-1"], ["DELETE", "/api/routines/r-1"], ["POST", "/api/routines/r-1/run"],
      ["POST", "/api/workflows"], ["PATCH", "/api/workflows/w-1"], ["POST", "/api/workflows/from-start"],
      ["POST", "/api/workflow-runs/run-1/steps/s-1/run-again"], ["POST", "/api/groups"],
    ] as const) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBe(MEMBER_AUTOMATION_REFUSAL);
    for (const [method, path] of [
      ["GET", "/api/routines"], ["GET", "/api/workflows"], ["POST", "/api/bots/seira/tasks"], ["POST", "/api/bots/seira/messages"],
      ["GET", "/api/threads/t-alice/messages"], ["POST", "/api/bots/seira/sign-in-cards/card-1/done"],
    ] as const) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBeNull();
  });

  it("refuses nothing to the owner, an admin or anyone while sharing is off", () => {
    for (const [method, path] of browserPaths) expect(memberRequestRefusal(false, method, path)).toBeNull();
    expect(memberRequestRefusal(false, "POST", "/api/routines")).toBeNull();
  });

  it("refuses it at the gate before the scope check, and lets an admin's session through", () => {
    const sessions = new SessionRegistry({ file: join(tempDir("seira-shared-gate-"), "sessions.json") });
    const pair = (scopes: Array<"admin" | "client">) => {
      const { code } = sessions.openPairing({ scopes });
      const paired = sessions.exchange({ code, label: "phone", source: "203.0.113.9" });
      if (!paired.ok) throw new Error(paired.error);
      return paired.token;
    };
    const gate = (token: string, method: string, path: string) => resolveRequestAuth(
      { headers: { host: "c-1.seira.bot", authorization: `Bearer ${token}` }, method, socket: {} } as never,
      { sessions, cookieName: "seira_session_test", streamPath: "/api/events", url: new URL(path, "http://x"),
        restricted: (session, m, p) => memberRequestRefusal(sharedDesktopMember(true, { kind: "session", scopes: session.scopes }), m, p) },
    );
    const member = pair(["client"]), owner = pair(["admin", "client"]);
    const refused = gate(member, "GET", "/api/bots/seira/browser/live");
    expect(refused.auth).toBeNull();
    expect(refused.status).toBe(403);
    expect(refused.error).toBe(MEMBER_BROWSER_REFUSAL);
    expect(gate(member, "GET", "/api/bots").auth?.kind).toBe("session");
    expect(gate(owner, "GET", "/api/bots/seira/browser/live").auth?.kind).toBe("session");
  });
});

describe("AC-07 only the owner or an admin approves a member's tool", () => {
  it("lets a member decline a card or answer a question, never approve one", () => {
    expect(memberCardRefusal(true, "allow")).toBe(MEMBER_CARD_REFUSAL);
    expect(memberCardRefusal(true, "allow-always")).toBe(MEMBER_CARD_REFUSAL);
    expect(memberCardRefusal(true, "deny")).toBeNull();
    expect(memberCardRefusal(true, "answer")).toBeNull();
    expect(memberCardRefusal(false, "allow")).toBeNull();
  });

  it("runs a turn a member started as theirs while shared, and keeps a running one so after sharing stops", () => {
    const state = { shared: true, held: new Set<string>() };
    const turns = createMemberTurns({ shared: () => state.shared, starter, admins: () => new Set([admin]), held: (id) => state.held.has(id) });
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.driven("t-admin")).toBe(false);
    expect(turns.driven("t-owner")).toBe(false);
    state.held.add("t-alice");
    state.shared = false;
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.driven("t-bob")).toBe(false);
  });

  it("counts a person whose admin device is gone as a member, so their conversation asks more", () => {
    const turns = createMemberTurns({ shared: () => true, starter, admins: () => new Set(), held: () => false });
    expect(turns.driven("t-admin")).toBe(true);
  });

  it("lets a member's turn read only the conversations the same person started", () => {
    const turns = createMemberTurns({ shared: () => true, starter, admins: () => new Set([admin]), held: () => false });
    expect(turns.readable("t-alice")("t-alice-2")).toBe(true);
    expect(turns.readable("t-alice")("t-owner")).toBe(false);
    expect(turns.readable("t-alice")("t-bob")).toBe(false);
    expect(turns.readable("t-alice")("t-admin")).toBe(false);
    expect(turns.readable("t-owner")("t-bob")).toBe(true);
    expect(turns.readable("t-admin")("t-alice")).toBe(true);
  });
});

describe("AC-09 a member sees only the conversations they started", () => {
  const bots = [{
    id: "seira", threadId: "t-main", visibility: "everyone",
    tasks: ["t-owner", "t-alice", "t-alice-2", "t-bob", "t-admin"].map((threadId) => ({ threadId })),
  }] as unknown as BotRecord[];
  const groups = [{ id: "room", threadId: "t-room", memberIds: ["seira"] }] as unknown as GroupRecord[];
  const botFor = (threadId: string) => bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId));
  const sharing = { on: true };
  const host = createVisibilityHost({
    store: () => ({
      bots, groups, bot: (id: string) => bots.find((bot) => bot.id === id), group: (id: string) => groups.find((group) => group.id === id),
      botByThread: botFor, groupByThread: (threadId: string) => groups.find((group) => group.threadId === threadId), patchGroup: () => undefined,
    }) as never,
    routines: () => null, team: false, threadsReferencing: () => [],
    variant: () => (sharing.on ? "shared" : ""),
    audiencesFor: (viewer) => (viewer.kind === "member" && sharing.on ? memberAudiences(viewer.email, starter) : undefined),
  });
  const session = (email: string | undefined, scopes: string[]) =>
    ({ kind: "session", session: { id: `s-${email ?? "none"}`, ...(email ? { email } : {}), scopes }, via: "bearer", scopes }) as unknown as RequestAuth;
  const shown = (auth: RequestAuth) => {
    const visible = host.visibleTo(host.viewerFor(auth));
    return ["t-main", "t-owner", "t-alice", "t-alice-2", "t-bob", "t-admin", "t-room"].filter((threadId) => visible.thread(threadId));
  };
  afterEach(() => { sharing.on = true; host.forgetVisibility(); });

  it("shows a member their own conversations, and none of the owner's, another member's or a room", () => {
    const visible = host.visibleTo(host.viewerFor(session("alice@example.test", ["client"])));
    expect(shown(session("alice@example.test", ["client"]))).toEqual(["t-alice", "t-alice-2"]);
    expect(visible.group("room")).toBe(false);
    expect(visible.routineShown({ botId: "seira" })).toBe(false);
    expect(visible.level("seira")).toBe("chat");
  });

  it("shows a member without an address nothing", () => {
    expect(shown(session(undefined, ["client"]))).toEqual([]);
  });

  it("shows the owner and an admin every conversation", () => {
    const all = ["t-main", "t-owner", "t-alice", "t-alice-2", "t-bob", "t-admin", "t-room"];
    expect(shown({ kind: "loopback", scopes: ["admin", "client"] } as RequestAuth)).toEqual(all);
    expect(shown(session("admin@example.test", ["admin", "client"]))).toEqual(all);
  });

  it("shows a member everything again once sharing stops, from a fresh view", () => {
    expect(shown(session("alice@example.test", ["client"]))).toEqual(["t-alice", "t-alice-2"]);
    sharing.on = false;
    expect(shown(session("alice@example.test", ["client"]))).toEqual(["t-main", "t-owner", "t-alice", "t-alice-2", "t-bob", "t-admin", "t-room"]);
  });
});

describe("AC-10 a sign-in while shared goes to the admin audit log", () => {
  it("writes who signed in and with which scopes", async () => {
    const dataDir = tempDir("seira-shared-audit-");
    const at = new Date();
    appendAdminAction(dataDir, { ...sharedSignInRow({ id: "s-1", email: "alice@example.test", scopes: ["client"], label: "Alice's phone" }), at: at.toISOString() });
    await flushAdminActivity(dataDir);
    const rows = readFileSync(adminActivityFileFor(dataDir, at), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: "session", action: "session.sign-in",
      target: { kind: "session", id: "s-1", name: "alice@example.test" },
      after: { scopes: ["client"] },
      actor: { kind: "session", sessionId: "s-1", label: "Alice's phone", email: "alice@example.test" },
    });
  });

  it("names a device paired without an address by its label", () => {
    expect(sharedSignInRow({ id: "s-2", scopes: ["client"], label: "Tablet" })).toMatchObject({
      target: { kind: "session", id: "s-2", name: "Tablet" }, actor: { kind: "session", sessionId: "s-2", label: "Tablet" },
    });
  });
});
