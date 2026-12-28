import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import "./server-line-packs.ts";
import { adminActivityFileFor, appendAdminAction, flushAdminActivity } from "./admin-activity.ts";
import { TOOL_BRIDGE_ENV } from "./drivers/agents-bridge.ts";
import { handoffShown, memberBot, startVisible, workflowRunVisible, workflowVisible } from "./bot-visibility.ts";
import { createVisibilityHost } from "./host/visibility-host.ts";
import { personKey } from "./person-key.ts";
import { PROVENANCE_PROMPT } from "./provenance-label.ts";
import { resolveRequestAuth, type RequestAuth } from "./request-auth.ts";
import { serverLine } from "./server-lines.ts";
import { SessionRegistry } from "./sessions.ts";
import { SharedMemberThreads } from "./shared-member-threads.ts";
import {
  createMemberTurns,
  defaultLineName,
  desktopPeoplePlace,
  memberAudiences,
  memberCardRefusal,
  memberMemoryHits,
  memberPartFilter,
  memberReadingPatch,
  memberRequestRefusal,
  memberTurnSettings,
  memberWrote,
  seedSharedMemberThreads,
  sharedDesktopMember,
  sharedSignInRow,
  turnIdentity,
} from "./shared-desktop.ts";
import type { BotRecord, GroupRecord } from "./store.ts";
import { buildSystemPrompt, type PromptPart } from "./system-prompt.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { ThreadStarters } from "./thread-starters.ts";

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
const BROWSER_REFUSAL = serverLine(undefined, "server.sharedDesktop.browserRefusal");
const AUTOMATION_REFUSAL = serverLine(undefined, "server.sharedDesktop.automationRefusal");
const CARD_REFUSAL = serverLine(undefined, "server.sharedDesktop.cardRefusal");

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
    for (const [method, path] of browserPaths) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBe(BROWSER_REFUSAL);
  });

  it("refuses a member's new routine, workflow or room, and lets them read and chat", () => {
    for (const [method, path] of [
      ["POST", "/api/routines"], ["PATCH", "/api/routines/r-1"], ["DELETE", "/api/routines/r-1"], ["POST", "/api/routines/r-1/run"],
      ["POST", "/api/workflows"], ["PATCH", "/api/workflows/w-1"], ["PATCH", "/api/workflows/w-1/words"], ["POST", "/api/workflows/from-start"],
      ["POST", "/api/workflow-runs/run-1/steps/s-1/run-again"], ["POST", "/api/groups"],
      ["POST", "/api/routine-runs/run-1/cancel"],
    ] as const) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBe(AUTOMATION_REFUSAL);
    for (const [method, path] of [
      ["GET", "/api/routines"], ["GET", "/api/workflows"], ["POST", "/api/bots/seira/tasks"], ["POST", "/api/bots/seira/messages"],
      ["GET", "/api/threads/t-alice/messages"], ["POST", "/api/bots/seira/secret-cards/card-1/dismiss"],
      // A member marks a run seen; the route itself checks that the run is one they can see.
      ["POST", "/api/routine-runs/run-1/seen"], ["POST", "/api/routine-runs/seen-all"],
    ] as const) expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBeNull();
  });

  it("refuses a member every todo change, a bot's Data, the bot order, a spoken reply, a call and a card that goes on", () => {
    const refusals: Array<[string, string, "todoRefusal" | "dataRefusal" | "orderRefusal" | "voiceRefusal" | "callRefusal" | "cardRefusal"]> = [
      ["POST", "/api/todos", "todoRefusal"], ["PATCH", "/api/todos/td-1", "todoRefusal"], ["DELETE", "/api/todos/td-1", "todoRefusal"],
      ["POST", "/api/todos/td-1/start", "todoRefusal"], ["POST", "/api/todos/queue", "todoRefusal"], ["POST", "/api/board/close", "todoRefusal"],
      ["GET", "/api/bots/seira/data", "dataRefusal"], ["GET", "/api/bots/seira/data/sheet-1", "dataRefusal"], ["POST", "/api/bots/seira/data/sheet-1/rows", "dataRefusal"],
      ["PUT", "/api/bots/order", "orderRefusal"],
      ["POST", "/api/tts/speak", "voiceRefusal"], ["POST", "/api/tts/prepare", "voiceRefusal"],
      ["POST", "/api/live/session", "callRefusal"], ["GET", "/api/live/call", "callRefusal"], ["POST", "/api/live/call/end", "callRefusal"],
      ["PATCH", "/api/live/settings", "callRefusal"], ["POST", "/api/live/relay", "callRefusal"], ["POST", "/api/call/voice-preview", "callRefusal"],
      ["POST", "/api/bots/seira/secret-cards/card-1/save", "cardRefusal"], ["POST", "/api/bots/seira/secret-cards/card-1/use", "cardRefusal"],
      ["POST", "/api/bots/seira/secret-cards/card-1/resume", "cardRefusal"], ["POST", "/api/bots/seira/connector-cards/card-1/resume", "cardRefusal"],
      ["POST", "/api/bots/seira/connector-cards/card-1/authorize", "cardRefusal"], ["POST", "/api/bots/seira/sign-in-cards/card-1/done", "cardRefusal"],
    ];
    for (const [method, path, line] of refusals) {
      expect(memberRequestRefusal(true, method, path), `${method} ${path}`).toBe(serverLine(undefined, `server.sharedDesktop.${line}`));
      expect(memberRequestRefusal(false, method, path), `${method} ${path}`).toBeNull();
    }
    expect(memberRequestRefusal(true, "GET", "/api/todos")).toBeNull();
    expect(memberRequestRefusal(true, "GET", "/api/board")).toBeNull();
  });

  it("refuses a member's change to a bot's name or instructions, and lets them read it", () => {
    expect(memberRequestRefusal(true, "PATCH", "/api/bots/seira/profile")).toBe(serverLine(undefined, "server.sharedDesktop.settingsRefusal"));
    expect(memberRequestRefusal(true, "GET", "/api/bots/seira")).toBeNull();
    expect(memberRequestRefusal(false, "PATCH", "/api/bots/seira/profile")).toBeNull();
  });

  it("words each refusal in the person's language", () => {
    expect(memberRequestRefusal(true, "GET", "/api/bots/seira/browser/live", "pt-br")).toBe(serverLine("pt-br", "server.sharedDesktop.browserRefusal"));
    expect(memberCardRefusal(true, "allow", "pt-br")).toBe(serverLine("pt-br", "server.sharedDesktop.cardRefusal"));
    expect(serverLine("pt-br", "server.sharedDesktop.cardRefusal")).not.toBe(CARD_REFUSAL);
  });

  it("refuses nothing to the owner, an admin or anyone while sharing is off", () => {
    for (const [method, path] of browserPaths) expect(memberRequestRefusal(false, method, path)).toBeNull();
    expect(memberRequestRefusal(false, "POST", "/api/routines")).toBeNull();
    expect(memberRequestRefusal(false, "POST", "/api/routine-runs/run-1/cancel")).toBeNull();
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
    expect(refused.error).toBe(BROWSER_REFUSAL);
    expect(gate(member, "GET", "/api/bots").auth?.kind).toBe("session");
    expect(gate(owner, "GET", "/api/bots/seira/browser/live").auth?.kind).toBe("session");
  });
});

describe("AC-07 only the owner or an admin approves a member's tool", () => {
  it("lets a member decline a card or answer a question, never approve one", () => {
    expect(memberCardRefusal(true, "allow")).toBe(CARD_REFUSAL);
    expect(memberCardRefusal(true, "allow-always")).toBe(CARD_REFUSAL);
    expect(memberCardRefusal(true, "deny")).toBeNull();
    expect(memberCardRefusal(true, "answer")).toBeNull();
    expect(memberCardRefusal(false, "allow")).toBeNull();
  });

  it("runs a turn in a conversation a member used while shared as theirs, also after sharing stops and after a turn ends", () => {
    const state = { shared: true };
    const turns = createMemberTurns({ shared: () => state.shared, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.driven("t-admin")).toBe(false);
    expect(turns.driven("t-owner")).toBe(false);
    expect(turns.begin("t-alice", "g1", false)).toBe(true);
    state.shared = false;
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.driven("t-bob")).toBe(false);
    turns.end("t-alice", "g1");
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.driven("t-owner")).toBe(false);
  });

  it("gives the owner's turn and a member's turn on the same conversation each their own rule, from start to end", () => {
    const turns = createMemberTurns({ shared: () => true, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(turns.begin("t-owner", "owner-1", false)).toBe(false);
    expect(turns.driven("t-owner")).toBe(false);
    expect(turns.begin("t-owner", "handed-2", true)).toBe(true);
    expect(turns.driven("t-owner")).toBe(true);
    turns.end("t-owner", "owner-1");
    expect(turns.driven("t-owner")).toBe(true);
    turns.end("t-owner", "handed-2");
    expect(turns.driven("t-owner")).toBe(false);
    expect(turns.begin("t-owner", "handed-3", true)).toBe(true);
    expect(turns.begin("t-owner", "owner-4", false)).toBe(false);
    expect(turns.driven("t-owner")).toBe(false);
  });

  it("keeps every turn of a member's conversation confined when sharing stops, and never a turn of the owner's conversation", () => {
    const state = { shared: true };
    const turns = createMemberTurns({ shared: () => state.shared, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    const member = turns.begin("t-alice", "g1", false);
    state.shared = false;
    expect(member).toBe(true);
    expect(turns.driven("t-alice")).toBe(member);
    expect(turns.begin("t-alice", "g2", false)).toBe(true);
    expect(turns.driven("t-alice")).toBe(true);
    expect(turns.begin("t-owner", "g3", false)).toBe(false);
    expect(turns.driven("t-owner")).toBe(false);
  });

  it("treats a held turn with no recorded starter as a member's, and lets it read no other conversation", () => {
    const state = { shared: true };
    const turns = createMemberTurns({ shared: () => state.shared, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(turns.begin("t-unknown", "g1", true)).toBe(true);
    state.shared = false;
    expect(turns.driven("t-unknown")).toBe(true);
    for (const other of ["t-alice", "t-bob", "t-owner", "t-unknown"]) expect(turns.readable("t-unknown")(other), other).toBe(false);
  });

  it("names the member whose conversation it is while shared, and nobody for the owner's or an admin's", () => {
    const state = { shared: true };
    const turns = createMemberTurns({ shared: () => state.shared, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(turns.memberOf("t-alice")).toBe(alice);
    expect(turns.memberOf("t-admin")).toBeUndefined();
    expect(turns.memberOf("t-owner")).toBeUndefined();
    state.shared = false;
    expect(turns.memberOf("t-alice")).toBeUndefined();
  });

  it("counts a person whose admin device is gone as a member, so their conversation asks more", () => {
    const turns = createMemberTurns({ shared: () => true, starter, admins: () => new Set(), sharedThreads: new Set() });
    expect(turns.driven("t-admin")).toBe(true);
  });

  it("lets a member's turn read only the conversations the same person started", () => {
    const turns = createMemberTurns({ shared: () => true, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(turns.readable("t-alice")("t-alice-2")).toBe(true);
    expect(turns.readable("t-alice")("t-owner")).toBe(false);
    expect(turns.readable("t-alice")("t-bob")).toBe(false);
    expect(turns.readable("t-alice")("t-admin")).toBe(false);
    expect(turns.readable("t-owner")("t-bob")).toBe(true);
    expect(turns.readable("t-admin")("t-alice")).toBe(true);
  });
});

describe("a member's conversation after sharing stops", () => {
  const setup = (dir: string, state: { shared: boolean }) => {
    const threadStarters = new ThreadStarters(join(dir, "thread-starters.json"));
    const turns = createMemberTurns({
      shared: () => state.shared,
      starter: (threadId) => threadStarters.get(threadId),
      admins: () => new Set([admin]),
      sharedThreads: new SharedMemberThreads(join(dir, "shared-member-threads.json")),
    });
    threadStarters.onRecord(turns.opened);
    return { threadStarters, turns };
  };

  it("leaves a conversation a person without the admin scope opened on a computer never shared as before", () => {
    const { threadStarters, turns } = setup(tempDir("seira-member-never-shared-"), { shared: false });
    threadStarters.set("t-device", alice);
    expect(turns.driven("t-device")).toBe(false);
    expect(turns.begin("t-device", "g1", false)).toBe(false);
    expect(turns.driven("t-device")).toBe(false);
    expect(turns.readable("t-device")("t-owner")).toBe(true);
    // A conversation that reads no other one, whoever opened it.
    const alone = createMemberTurns({ shared: () => false, starter, admins: () => new Set([admin]), sharedThreads: new Set(), alone: (threadId) => threadId === "t-owner" });
    expect(["t-owner", "t-admin"].map((threadId) => alone.readable(threadId)("t-owner"))).toEqual([true, true]);
    expect(["t-owner", "t-admin"].map((threadId) => alone.readable(threadId)("t-bob"))).toEqual([false, true]);
    expect(turns.memberOf("t-device")).toBeUndefined();
  });

  it("keeps a conversation a member opened while shared confined after sharing stops, and its new turn begins confined", () => {
    const state = { shared: true };
    const { threadStarters, turns } = setup(tempDir("seira-member-opened-shared-"), state);
    threadStarters.set("t-queued", alice);
    state.shared = false;
    expect(turns.driven("t-queued")).toBe(true);
    expect(turns.begin("t-queued", "g1", false)).toBe(true);
    expect(turns.readable("t-queued")("t-owner")).toBe(false);
    turns.end("t-queued", "g1");
    expect(turns.driven("t-queued")).toBe(true);
    threadStarters.set("t-later", alice);
    expect(turns.driven("t-later")).toBe(false);
  });

  it("keeps a conversation a member used while shared confined after sharing stops, also one opened before sharing", () => {
    const state = { shared: false };
    const { threadStarters, turns } = setup(tempDir("seira-member-used-shared-"), state);
    threadStarters.set("t-earlier", alice);
    state.shared = true;
    turns.begin("t-earlier", "g1", false);
    turns.end("t-earlier", "g1");
    state.shared = false;
    expect(turns.begin("t-earlier", "g2", false)).toBe(true);
  });

  it("never confines the owner's conversation or an admin's, while shared or after", () => {
    const state = { shared: true };
    const { threadStarters, turns } = setup(tempDir("seira-member-owner-"), state);
    threadStarters.set("t-admin", admin);
    expect(turns.begin("t-owner", "g1", false)).toBe(false);
    expect(turns.begin("t-admin", "g2", false)).toBe(false);
    state.shared = false;
    expect(turns.driven("t-owner")).toBe(false);
    expect(turns.driven("t-admin")).toBe(false);
    expect(turns.begin("t-owner", "g3", false)).toBe(false);
  });

  it("keeps a conversation handed work from a member's conversation after Stop confined for its next turn too", () => {
    const state = { shared: true };
    const { threadStarters, turns } = setup(tempDir("seira-member-handed-on-"), state);
    threadStarters.set("t-chat", alice);
    state.shared = false;
    threadStarters.set("t-work", alice);
    expect(turns.begin("t-work", "g1", true)).toBe(true);
    turns.end("t-work", "g1");
    expect(turns.driven("t-work")).toBe(true);
    expect(turns.begin("t-work", "g2", false)).toBe(true);
    threadStarters.set("t-fresh", alice);
    turns.handedOn("t-chat", "t-fresh");
    expect(turns.driven("t-fresh")).toBe(true);
    threadStarters.set("t-from-owner", alice);
    turns.handedOn("t-owner", "t-from-owner");
    expect(turns.driven("t-from-owner")).toBe(false);
  });

  it("keeps the mark for this run when its file cannot be saved, and the turn still begins", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const state = { shared: true };
      const turns = createMemberTurns({
        shared: () => state.shared, starter, admins: () => new Set([admin]),
        sharedThreads: new SharedMemberThreads(join(tempDir("seira-member-unsaved-"), "missing", "shared-member-threads.json")),
      });
      expect(turns.begin("t-alice", "g1", false)).toBe(true);
      state.shared = false;
      expect(turns.begin("t-alice", "g2", false)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the conversations a member used while shared after a restart", () => {
    const dir = tempDir("seira-member-restart-");
    const before = setup(dir, { shared: true });
    before.threadStarters.set("t-alice", alice);
    before.threadStarters.set("t-admin", admin);
    const after = setup(dir, { shared: false });
    expect(after.turns.driven("t-alice")).toBe(true);
    expect(after.turns.begin("t-alice", "g1", false)).toBe(true);
    expect(after.turns.driven("t-admin")).toBe(false);
    expect(statSync(join(dir, "shared-member-threads.json")).mode & 0o777).toBe(0o600);
  });
});

describe("a restart after the list of member conversations was damaged", () => {
  const restart = (dir: string) => {
    const threadStarters = new ThreadStarters(join(dir, "thread-starters.json"));
    const threads = new SharedMemberThreads(join(dir, "shared-member-threads.json"));
    seedSharedMemberThreads({ desktop: true, sharedBefore: true, threads, starters: threadStarters.entries(), memberKey: (person) => person !== admin });
    return createMemberTurns({ shared: () => false, starter: (threadId) => threadStarters.get(threadId), admins: () => new Set([admin]), sharedThreads: threads });
  };

  it("keeps a member's conversation confined after a save of the list failed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const dir = tempDir("seira-member-save-failed-");
      const file = join(dir, "shared-member-threads.json");
      new SharedMemberThreads(file).seed([]);
      const threadStarters = new ThreadStarters(join(dir, "thread-starters.json"));
      const turns = createMemberTurns({
        shared: () => true, starter: (threadId) => threadStarters.get(threadId), admins: () => new Set([admin]),
        sharedThreads: new SharedMemberThreads(file, undefined, () => {
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        }),
      });
      threadStarters.onRecord(turns.opened);
      threadStarters.set("t-alice", alice);
      threadStarters.set("t-admin", admin);
      expect(existsSync(file)).toBe(false);
      const after = restart(dir);
      expect(after.driven("t-alice")).toBe(true);
      expect(after.begin("t-alice", "g1", false)).toBe(true);
      expect(after.driven("t-admin")).toBe(false);
      expect(after.driven("t-owner")).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a member's conversation confined after a save failed and the old list could not be removed", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const dir = tempDir("seira-member-remove-failed-");
      const file = join(dir, "shared-member-threads.json");
      new SharedMemberThreads(file).seed(["t-old"]);
      const readOnly = () => {
        throw Object.assign(new Error("read-only file system"), { code: "EROFS" });
      };
      const threadStarters = new ThreadStarters(join(dir, "thread-starters.json"));
      const turns = createMemberTurns({
        shared: () => true, starter: (threadId) => threadStarters.get(threadId), admins: () => new Set([admin]),
        sharedThreads: new SharedMemberThreads(file, undefined, readOnly, readOnly),
      });
      threadStarters.onRecord(turns.opened);
      threadStarters.set("t-alice", alice);
      threadStarters.set("t-admin", admin);
      expect(JSON.parse(readFileSync(file, "utf8")), "the old list stays").toEqual(["t-old"]);
      const after = restart(dir);
      expect(after.driven("t-alice")).toBe(true);
      expect(after.begin("t-alice", "g1", false)).toBe(true);
      expect(after.driven("t-admin")).toBe(false);
      expect(after.driven("t-owner")).toBe(false);
      expect(JSON.parse(readFileSync(file, "utf8")), "the next start saves the list again").toContain("t-alice");
    } finally {
      warn.mockRestore();
    }
  });

  it("confines every member's conversation after a restart with a list it cannot parse", () => {
    const dir = tempDir("seira-member-list-broken-");
    const threadStarters = new ThreadStarters(join(dir, "thread-starters.json"));
    threadStarters.set("t-device", alice);
    threadStarters.set("t-admin", admin);
    writeFileSync(join(dir, "shared-member-threads.json"), "[\"t-dev");
    const after = restart(dir);
    expect(after.driven("t-device")).toBe(true);
    expect(after.begin("t-device", "g1", false)).toBe(true);
    expect(after.driven("t-admin")).toBe(false);
    expect(after.driven("t-owner")).toBe(false);
  });
});

describe("each start of a desktop app with the saved list", () => {
  const people: [string, string][] = [["t-alice", alice], ["t-bob", bob], ["t-admin", admin]];
  const seed = (dir: string, desktop: boolean, sharedBefore: boolean) => {
    const threads = new SharedMemberThreads(join(dir, "shared-member-threads.json"));
    seedSharedMemberThreads({ desktop, sharedBefore, threads, starters: people, memberKey: (person) => person !== admin });
    return threads;
  };

  it("confines each conversation a person without the admin scope opened on a desktop that was shared before", () => {
    const dir = tempDir("seira-seed-shared-");
    seed(dir, true, true);
    const after = new SharedMemberThreads(join(dir, "shared-member-threads.json"));
    expect(["t-alice", "t-bob", "t-admin"].map((id) => after.has(id))).toEqual([true, true, false]);
  });

  it("confines nothing on a desktop never shared, and each member's conversation once it was shared, also with a list saved before", () => {
    const dir = tempDir("seira-seed-never-");
    expect(seed(dir, true, false).has("t-alice")).toBe(false);
    expect(existsSync(join(dir, "shared-member-threads.json"))).toBe(false);
    new SharedMemberThreads(join(dir, "shared-member-threads.json")).seed([]);
    const shared = seed(dir, true, true);
    expect(["t-alice", "t-bob", "t-admin"].map((id) => shared.has(id))).toEqual([true, true, false]);
  });

  it("never seeds on a server that is not a desktop app", () => {
    const dir = tempDir("seira-seed-server-");
    expect(seed(dir, false, true).has("t-alice")).toBe(false);
    expect(existsSync(join(dir, "shared-member-threads.json"))).toBe(false);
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

  it("shows a member their own conversations, and none of the owner's, another member's, a room or an automation", () => {
    const visible = host.visibleTo(host.viewerFor(session("alice@example.test", ["client"])));
    expect(shown(session("alice@example.test", ["client"]))).toEqual(["t-alice", "t-alice-2"]);
    expect(visible.group("room")).toBe(false);
    expect(visible.routineShown({ botId: "seira" })).toBe(false);
    expect(startVisible({ botId: "seira" }, visible, () => null)).toBe(false);
    expect(handoffShown({ threadId: "t-alice" }, visible)).toBe(true);
    expect(handoffShown({ threadId: "t-owner" }, visible)).toBe(false);
    expect(visible.noRooms).toBe(true);
    expect(visible.level("seira")).toBe("chat");
  });

  it("sends a member the bot with no main chat and no selected conversation of the owner's, and their own chats by their own names", () => {
    const wire = {
      id: "seira", threadId: "t-main", mainThreadId: "t-main", messages: [{ id: "m1" }], hasMore: true,
      tasks: [{ threadId: "t-main", title: "Main" }, { threadId: "t-owner" }, { threadId: "t-alice", title: "Plan a trip" }, { threadId: "t-alice-2" }, { threadId: "t-bob" }],
    };
    const sent = memberBot(wire, host.visibleTo(host.viewerFor(session("alice@example.test", ["client"])))) as Record<string, unknown>;
    expect(sent.threadId).toBeUndefined();
    expect(sent.mainThreadId).toBeUndefined();
    expect(sent.messages).toBeUndefined();
    expect(sent.hasMore).toBeUndefined();
    expect(sent.tasks).toEqual([{ threadId: "t-alice", title: "Plan a trip" }, { threadId: "t-alice-2" }]);
    const own = memberBot({ ...wire, threadId: "t-alice-2" }, host.visibleTo(host.viewerFor(session("alice@example.test", ["client"])))) as Record<string, unknown>;
    expect(own.threadId).toBe("t-alice-2");
    expect(own.messages).toEqual([{ id: "m1" }]);
  });

  it("shows a member without an address nothing", () => {
    expect(shown(session(undefined, ["client"]))).toEqual([]);
  });

  it("shows the owner and an admin every conversation", () => {
    const all = ["t-main", "t-owner", "t-alice", "t-alice-2", "t-bob", "t-admin", "t-room"];
    expect(shown({ kind: "loopback", scopes: ["admin", "client"] } as RequestAuth)).toEqual(all);
    expect(shown(session("admin@example.test", ["admin", "client"]))).toEqual(all);
    expect(startVisible({ botId: "seira" }, host.visibleTo(host.viewerFor(session("admin@example.test", ["admin", "client"]))), () => null)).toBe(true);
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

describe("a member has no Board, todos, memory or owner's setup", () => {
  it("counts a todo as a member's by its writer, by the conversation it came from, and from before this change", () => {
    const turns = createMemberTurns({ shared: () => false, starter, admins: () => new Set([admin]), sharedThreads: new Set() });
    expect(memberWrote({ person: { key: alice } }, turns)).toBe(true);
    expect(memberWrote({ person: { viewer: { kind: "member" } } }, turns)).toBe(true);
    expect(memberWrote({ source: { threadId: "t-bob" } }, turns)).toBe(true);
    expect(memberWrote({ threadId: "t-alice" }, turns)).toBe(true);
    expect(memberWrote({ person: { key: admin }, source: { threadId: "t-admin" } }, turns)).toBe(false);
    expect(memberWrote({ source: { threadId: "t-owner" } }, turns)).toBe(false);
    expect(memberWrote({}, turns)).toBe(false);
  });

  it("finds nothing of the owner's or the team's when a member's turn searches memory", () => {
    expect(memberMemoryHits(true, [{ id: "m-1" }])).toEqual([]);
    expect(memberMemoryHits(false, [{ id: "m-1" }])).toEqual([{ id: "m-1" }]);
  });

  it("lets a member's read of a bot change nothing, and says so without an error", () => {
    const read = { unread: false, pinnedMessageId: "m-1", pinned: true, sidebarHidden: false, welcomed: true };
    expect(memberReadingPatch(true, read)).toBe(true);
    expect(read).toEqual({});
    const mixed: Record<string, unknown> = { unread: false, name: "Renamed" };
    expect(memberReadingPatch(true, mixed)).toBe(false);
    expect(mixed).toEqual({ name: "Renamed" });
    const owner = { unread: false };
    expect(memberReadingPatch(false, owner)).toBe(false);
    expect(owner).toEqual({ unread: false });
  });
});

describe("a member's turn builds its instructions from an allowlist", () => {
  const turn = (member: boolean, parts: PromptPart[] = [], rules?: string, memberInstructions?: string) =>
    buildSystemPrompt("BOT-PERSONA-MARK", "BOT-SOUL-MARK", parts, { env: { [TOOL_BRIDGE_ENV]: "1" } },
      { replyStyle: "conversational", rules, keep: memberPartFilter(member), memberInstructions });
  const mark = (id: string) => `PRIVATE-${id}-MARK`;
  const planted = (ids: readonly string[]): PromptPart[] => ids.map((id) => ({ id, label: id, text: ` ${mark(id)}` }));

  const PRIVATE_INPUTS: Record<string, readonly string[]> = {
    "what the owner wrote about themselves and the people they know": ["user-profile", "people", "long-waits"],
    "the owner's and the team's memory": ["memory", "memory-rules", "team-memory", "section-context", "recall"],
    "the owner's other work and automations": ["recent", "active-routines", "routine", "routine-execution", "automation-reply", "webhook", "outstanding", "teammate-questions", "assignment"],
    "the owner's credentials and connected accounts": ["credential", "composio", "mcp", "to-connect", "email", "github", "meetings", "data", "tools-off", "just-do-it"],
    "the owner's computer, folders and setup": ["setup", "files", "shell", "computer", "plan", "computer-selection", "cloud-home", "phone-link", "browser", "device", "device-place"],
    "the owner's team": ["coordination", "roster", "availability", "mentions"],
    "the owner's skills and playbooks": ["skills", "skill-instructions", "playbooks", "learn", "profile"],
  };

  it.each(Object.entries(PRIVATE_INPUTS))("leaves %s out of a member's turn and keeps it on the owner's", (_inputs, ids) => {
    const parts = planted(ids);
    const member = turn(true, parts), owner = turn(false, parts);
    for (const id of ids) {
      expect(member.text, id).not.toContain(mark(id));
      expect(owner.text, id).toContain(mark(id));
    }
    expect(member.roster).toBe("");
  });

  it("leaves the owner's rules for every bot out of a member's turn and keeps them on the owner's", () => {
    expect(turn(true, [], mark("every-bot-rules")).text).not.toContain(mark("every-bot-rules"));
    expect(turn(false, [], mark("every-bot-rules")).text).toContain(mark("every-bot-rules"));
  });

  it("leaves a part it does not know out of a member's turn", () => {
    const parts = planted(["a-part-added-later"]);
    expect(turn(true, parts).text).not.toContain(mark("a-part-added-later"));
    expect(turn(false, parts).text).toContain(mark("a-part-added-later"));
  });

  it("keeps who the bot is, the shared instructions, how it replies and who is speaking on a member's turn", () => {
    const { text, sections } = turn(true, [{ id: "provenance", label: "Who is speaking", text: PROVENANCE_PROMPT }, ...planted(["files"])], undefined, "SHARED-MEMBER-MARK");
    expect(sections.map((section) => section.id)).toEqual(["persona", "member-instructions", "tool-bridge", "reply-style", "provenance", "reply-habits"]);
    expect(text).toContain("BOT-PERSONA-MARK");
    expect(text).toContain("SHARED-MEMBER-MARK");
  });

  it("leaves the bot's own instructions out of a member's turn and keeps them on the owner's", () => {
    expect(turn(true, [], undefined, "SHARED-MEMBER-MARK").text).not.toContain("BOT-SOUL-MARK");
    expect(turn(true).sections.map((section) => section.id)).not.toContain("member-instructions");
    const owner = turn(false, [], undefined, "SHARED-MEMBER-MARK");
    expect(owner.text).toContain("BOT-SOUL-MARK");
    expect(owner.text).not.toContain("SHARED-MEMBER-MARK");
  });

  it("gives a member's turn the bot's name and the shared instructions, never what the owner wrote", () => {
    const bot = { name: "Scout", title: "OWNER-TITLE", description: "OWNER-ABOUT", soul: "OWNER-SOUL", memberInstructions: "SHARED" };
    const member = turnIdentity(true, bot, "OWNER-PERSONA");
    expect(member.persona).toContain("Scout");
    expect(JSON.stringify(member)).not.toMatch(/OWNER-/);
    expect(member).toMatchObject({ soul: "", memberInstructions: "SHARED" });
    expect(turnIdentity(true, { name: "Scout", soul: "OWNER-SOUL" }, "OWNER-PERSONA")).toMatchObject({ soul: "", memberInstructions: "" });
    expect(turnIdentity(false, bot, "OWNER-PERSONA")).toEqual({ persona: "OWNER-PERSONA", soul: "OWNER-SOUL" });
  });

  it("never calls a line in a member's conversation by the owner's name", () => {
    expect(defaultLineName(true, "Owner Name")).toBe("User");
    expect(defaultLineName(false, "Owner Name")).toBe("Owner Name");
    expect(defaultLineName(false, "  ")).toBe("User");
    expect(defaultLineName(false, undefined)).toBe("User");
  });
});

describe("a member's access on a shared desktop", () => {
  const bots = [
    { id: "seira", threadId: "t-main", visibility: "everyone", tasks: [{ threadId: "t-alice" }] },
    { id: "helper", threadId: "t-helper", visibility: "everyone", tasks: [] },
    { id: "mine", threadId: "t-mine", visibility: "everyone", createdBy: "alice@example.test", tasks: [] },
  ] as unknown as BotRecord[];
  const references = new Map<string, string[]>([["owner-file.png", ["t-owner"]], ["alice-file.png", ["t-alice"]]]);
  const hostWith = (grant: { bots: string[] } | null) => createVisibilityHost({
    store: () => ({
      bots, groups: [], bot: (id: string) => bots.find((bot) => bot.id === id), group: () => undefined,
      botByThread: (threadId: string) => bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId) || threadId === "t-owner"),
      groupByThread: () => undefined, patchGroup: () => undefined,
    }) as never,
    routines: () => null, team: false, threadsReferencing: (name) => references.get(name) ?? [], variant: () => "shared",
    audiencesFor: (viewer) => (viewer.kind === "member" ? memberAudiences(viewer.email, starter) : undefined),
    ...(grant ? { grantFor: () => ({ departments: new Map(), bots: new Map(grant.bots.map((id) => [id, "chat" as const])) }) } : {}),
  });
  const aliceSees = (grant: { bots: string[] } | null) => {
    const host = hostWith(grant);
    return host.visibleTo(host.viewerFor({ kind: "session", session: { id: "s-alice", email: "alice@example.test", scopes: ["client"] }, via: "bearer", scopes: ["client"] } as unknown as RequestAuth));
  };

  it("limits a member to the bots their invite chose, even a bot everyone may see", () => {
    const visible = aliceSees({ bots: ["seira"] });
    expect(visible.bot("seira")).toBe(true);
    expect(visible.bot("helper")).toBe(false);
    expect(visible.level("helper")).toBe("none");
    expect(visible.level("seira")).toBe("chat");
  });

  it("lets a member chat at most, even with a bot they made", () => {
    expect(aliceSees(null).level("mine")).toBe("chat");
    expect(aliceSees(null).level("seira")).toBe("chat");
  });

  it("hides the owner's workflows and runs", () => {
    const visible = aliceSees(null);
    expect(workflowVisible({ steps: [{ kind: "bot", botId: "seira" }] }, visible)).toBe(false);
    expect(workflowRunVisible({ botIds: ["seira"] }, visible)).toBe(false);
  });

  it("gives a member a file only when no conversation hidden from them uses it", () => {
    const visible = aliceSees(null);
    expect(visible.attachment("alice-file.png", (name) => references.get(name) ?? [])).toBe(true);
    expect(visible.attachment("owner-file.png", (name) => references.get(name) ?? [])).toBe(false);
  });

  it("strips the owner's setup from the bot a member gets", () => {
    const sent = memberBot({
      id: "seira", threadId: "t-alice", messages: [], soul: "Owner's instructions", cwd: "/owner/project", folderAccess: { limited: true, folders: [{ path: "/owner/notes", write: false }] }, mcpServers: { files: { command: "npx" } },
      toolScope: { allow: ["native:*"] }, alwaysAllow: ["Bash"], browserProfile: "work", playbooks: ["p"], name: "Seira",
    }, aliceSees(null)) as Record<string, unknown>;
    for (const field of ["soul", "cwd", "folderAccess", "mcpServers", "toolScope", "alwaysAllow", "browserProfile", "playbooks"]) expect(sent[field], field).toBeUndefined();
    expect(sent.name).toBe("Seira");
  });
});

describe("memberTurnSettings", () => {
  const settings = { mcpFromUserConfig: true, userSkillsDir: "/home/owner/.claude/skills", mcpCallTimeoutMs: 60_000 };

  it("leaves the owner's own MCP servers and skills folder out of a member's turn", () => {
    expect(memberTurnSettings(true, settings)).toEqual({ mcpFromUserConfig: false, mcpCallTimeoutMs: 60_000 });
    expect(settings.userSkillsDir).toBe("/home/owner/.claude/skills");
  });

  it("changes nothing for the owner's or an admin's turn", () => {
    expect(memberTurnSettings(false, settings)).toBe(settings);
  });
});
