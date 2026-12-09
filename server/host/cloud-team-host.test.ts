import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createCloudTeamHost } from "./cloud-team-host.ts";

function host(team: { id: string; name: string } | null) {
  const starters = new Map([["ada-chat", "p_ada"], ["cleo-chat", "p_cleo"], ["main-chat", "nobody"]]);
  return createCloudTeamHost({
    team, dataDir: mkdtempSync(join(tmpdir(), "seira-team-host-")),
    store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
    starters, markers: new Set(["nobody"]),
  });
}

describe("whose browser a conversation uses", () => {
  it("on a Team Cloud: the member's for her private chat, the group chat's, the team's for the bot's main chat", () => {
    const team = host({ id: "team-acme-1", name: "Acme" });
    expect(team.browserAudience("ada-chat")).toBe("member:p_ada");
    expect(team.browserAudience("cleo-chat")).toBe("member:p_cleo");
    expect(team.browserAudience("room-chat")).toBe("room:launch");
    expect(team.browserAudience("main-chat")).toBe("team");
  });

  it("elsewhere: always the bot's own, whoever opened the conversation", () => {
    const mine = host(null);
    for (const thread of ["ada-chat", "room-chat", "main-chat"]) expect(mine.browserAudience(thread)).toBe("team");
    expect(mine.viewerBrowserAudience({ threadId: "cleo-chat", sees: () => false, person: "p_ada" })).toBe("team");
  });
});

describe("whose browser a person's live view shows", () => {
  const team = host({ id: "team-acme-1", name: "Acme" });
  const sees = (visible: string[]) => (threadId: string) => visible.includes(threadId);

  it("the conversation's they look at, when they may read it; none for one hidden from them", () => {
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "ada-chat", sees: sees(["ada-chat", "cleo-chat"]), person: "p_ben" }), "an admin reading Ada's chat sees Ada's browser").toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: "cleo-chat", sees: sees(["ada-chat"]), person: "p_ada" })).toBeNull();
    expect(team.viewerBrowserAudience({ threadId: "room-chat", sees: sees(["room-chat"]), person: "p_cleo" })).toBe("room:launch");
  });

  it("their own with no conversation named (the phone's view), and the team's for a session that names no person", () => {
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => false, person: "p_ada" })).toBe("member:p_ada");
    expect(team.viewerBrowserAudience({ threadId: null, sees: () => true, person: null })).toBe("team");
  });
});

describe("what a turn may read in another conversation", () => {
  const withReaders = (readersMayRead?: (threadId: string) => (other: string) => boolean) => createCloudTeamHost({
    team: { id: "team-acme-1", name: "Acme" }, dataDir: mkdtempSync(join(tmpdir(), "seira-team-host-")),
    store: { groupByThread: (threadId) => (threadId === "room-chat" ? { id: "launch" } : undefined) },
    starters: new Map([["main-chat", "nobody"], ["other-main", "nobody"], ["third-main", "nobody"]]), markers: new Set(["nobody"]),
    ...(readersMayRead ? { readersMayRead } : {}),
  });

  it("follows the audience rule alone when no member with a grant reads the conversation", () => {
    expect(withReaders().readableFrom("room-chat")("main-chat")).toBe(true);
    expect(withReaders(() => () => true).readableFrom("room-chat")("main-chat")).toBe(true);
    expect(withReaders(() => () => true).readableFrom("main-chat")("room-chat"), "a team chat never reads a room").toBe(false);
  });

  it("also needs every limited reader of the turn's conversation to read the other one (a bot outside the grant)", () => {
    const asked: string[] = [];
    const team = withReaders((threadId) => { asked.push(threadId); return (other) => other !== "other-main"; });
    const readable = team.readableFrom("main-chat");
    expect(readable("other-main")).toBe(false);
    expect(readable("third-main")).toBe(true);
    expect(asked, "the readers are worked out once for each turn's check, not for each conversation").toEqual(["main-chat"]);
  });

  it("never widens what the audience rule refuses", () => {
    const team = createCloudTeamHost({
      team: { id: "team-acme-1", name: "Acme" }, dataDir: mkdtempSync(join(tmpdir(), "seira-team-host-")),
      store: { groupByThread: () => undefined }, starters: new Map([["ada-chat", "p_ada"], ["main-chat", "nobody"]]), markers: new Set(["nobody"]),
      readersMayRead: () => () => true,
    });
    expect(team.readableFrom("main-chat")("ada-chat")).toBe(false);
  });
});
