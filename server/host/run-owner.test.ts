import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import { arrivalDecision, createRunOwners, guestsMayWrite, mayJoinRun, mayJoinTypedRun, mayRemoveQueued, mayRetry, mayStop, routeRunOwners, typedRunArrival, type RunOwnersDeps } from "./run-owner.ts";

const PRIYA = "p_priyapriyapriyapriyapr";
const TOM = "p_tomtomtomtomtomtomtomt";
const priya = { person: PRIYA, name: "Priya" };

describe("the rule", () => {
  it("lets only the asker's own line reach the run where several people write", () => {
    expect(arrivalDecision({ shared: true, asker: priya, from: PRIYA })).toBe("as-today");
    expect(arrivalDecision({ shared: true, asker: priya, from: TOM })).toBe("queue");
    expect(arrivalDecision({ shared: true, asker: priya })).toBe("queue");
    expect(arrivalDecision({ shared: true, asker: null, from: TOM })).toBe("queue");
  });

  it("changes nothing in a private chat or with one person", () => {
    expect(arrivalDecision({ shared: false, asker: priya, from: TOM })).toBe("as-today");
    expect(arrivalDecision({ shared: false, asker: null })).toBe("as-today");
    expect(mayStop({ shared: false, asker: priya, by: { person: TOM, admin: false } })).toBe(true);
    expect(mayRemoveQueued({ shared: false, sender: { name: "Priya", id: PRIYA }, by: { person: TOM, admin: false } })).toBe(true);
    expect(mayJoinRun({ shared: false, asker: priya, senders: [{ name: "Tom", id: TOM }], by: { person: TOM, admin: false } })).toBe(true);
  });

  it("lets the asker or an admin stop a person's run, and anyone who may chat stop a run no person asked for", () => {
    expect(mayStop({ shared: true, asker: priya, by: { person: PRIYA, admin: false } })).toBe(true);
    expect(mayStop({ shared: true, asker: priya, by: { person: TOM, admin: false } })).toBe(false);
    expect(mayStop({ shared: true, asker: priya, by: { admin: false } })).toBe(false);
    expect(mayStop({ shared: true, asker: priya, by: { person: TOM, admin: true } })).toBe(true);
    expect(mayStop({ shared: true, asker: null, by: { person: TOM, admin: false } })).toBe(true);
  });

  it("leaves a waiting line to its writer, and one no person wrote to an admin", () => {
    expect(mayRemoveQueued({ shared: true, sender: { name: "Tom", id: TOM }, by: { person: TOM, admin: false } })).toBe(true);
    expect(mayRemoveQueued({ shared: true, sender: { name: "Tom", id: TOM }, by: { person: PRIYA, admin: true } })).toBe(false);
    expect(mayRemoveQueued({ shared: true, sender: { name: "Slack" }, by: { person: TOM, admin: false } })).toBe(false);
    expect(mayRemoveQueued({ shared: true, by: { person: TOM, admin: true } })).toBe(true);
  });

  it("lets a request's writer or an admin run it again, and anyone one no person wrote", () => {
    const sender = { name: "Priya", id: PRIYA };
    expect(mayRetry({ shared: true, sender, by: { person: PRIYA, admin: false } })).toBe(true);
    expect(mayRetry({ shared: true, sender, by: { person: TOM, admin: false } })).toBe(false);
    expect(mayRetry({ shared: true, sender, by: { admin: false } })).toBe(false);
    expect(mayRetry({ shared: true, sender, by: { person: TOM, admin: true } })).toBe(true);
    expect(mayRetry({ shared: true, sender: { name: "Slack" }, by: { person: TOM, admin: false } })).toBe(true);
    expect(mayRetry({ shared: true, by: { person: TOM, admin: false } })).toBe(true);
    expect(mayRetry({ shared: false, sender, by: { person: TOM, admin: false } })).toBe(true);
  });

  it("joins waiting lines to the run only when the asker adds their own", () => {
    expect(mayJoinRun({ shared: true, asker: priya, senders: [{ name: "Priya", id: PRIYA }], by: { person: PRIYA, admin: false } })).toBe(true);
    expect(mayJoinRun({ shared: true, asker: priya, senders: [{ name: "Priya", id: PRIYA }, { name: "Tom", id: TOM }], by: { person: PRIYA, admin: false } })).toBe(false);
    expect(mayJoinRun({ shared: true, asker: priya, senders: [{ name: "Tom", id: TOM }], by: { person: TOM, admin: false } })).toBe(false);
    expect(mayJoinRun({ shared: true, asker: null, senders: [{ name: "Tom", id: TOM }], by: { person: TOM, admin: true } })).toBe(false);
  });
});

describe("who asked", () => {
  const lines = [
    { id: "m1", role: "user", kind: "text", sender: { name: "Priya", id: PRIYA } },
    { id: "m2", role: "user", kind: "text", sender: { name: "Slack" }, relayed: true },
    { id: "m3", role: "user", kind: "text", sender: { name: "Scout" }, peerAsk: { botId: "b" } },
    { id: "m4", role: "user", kind: "text", sender: { name: "Tom", id: TOM }, via: "api" },
  ];
  const owners = (request: ReturnType<RunOwnersDeps["directRequest"]>, room?: string) => createRunOwners({
    shared: () => true, directRequest: () => request, roomRequestMessageId: () => room, isRoom: () => room !== undefined,
    messages: () => lines, personName: (person) => (person === TOM ? "Tom" : undefined), language: () => undefined,
  });

  it("is the person whose own line the run answers", () => {
    expect(owners({ messageId: "m1" }).asker("t")).toEqual(priya);
    expect(owners(undefined, "m1").asker("t")).toEqual(priya);
  });

  it("is nobody for a relayed line, a bot's ask, an API line, a routine or webhook run, and a stopped run", () => {
    for (const messageId of ["m2", "m3", "m4"]) expect(owners({ messageId }).asker("t")).toBeNull();
    expect(owners({ messageId: "m1", automation: { kind: "schedule" } }).asker("t")).toBeNull();
    expect(owners({ messageId: "m1", stopped: true }).asker("t")).toBeNull();
    expect(owners({ origin: { kind: "outside" } }).asker("t")).toBeNull();
  });

  it("is the person work handed on runs for", () => {
    expect(owners({ origin: { kind: "user", request: "check the stock", person: TOM } }).asker("t")).toEqual({ person: TOM, name: "Tom" });
  });

  it("names a person with no name set as the People list does", () => {
    const dev = createRunOwners({ shared: () => true, directRequest: () => ({ messageId: "d1" }), roomRequestMessageId: () => undefined, isRoom: () => false,
      messages: () => [{ id: "d1", role: "user", kind: "text", sender: { name: "dev@acme.test", id: TOM } }], personName: () => "dev@acme.test", language: () => undefined });
    expect(dev.stopRefusal("t", { person: PRIYA, admin: false })).toBe("Only Dev or an admin can stop this.");
    expect(dev.askedBy({ threadId: "t", busy: true })).toEqual({ askedBy: { name: "Dev", id: TOM } });
    expect(dev.shownSender("t", { name: "dev@acme.test", id: TOM })).toEqual({ name: "Dev", id: TOM });
  });

  it("names the request's writer when someone else may not run it again", () => {
    const sender = { name: "priya@acme.test", id: PRIYA };
    expect(owners(undefined).retryRefusal("t", sender, { person: TOM, admin: false })).toBe("Only Priya or an admin can run this request again.");
    expect(owners(undefined).retryRefusal("t", sender, { person: PRIYA, admin: false })).toBeNull();
    expect(owners(undefined).retryRefusal("t", sender, { person: TOM, admin: true })).toBeNull();
  });

  it("is, where only subagent groups run, whoever approved them", () => {
    const refusal = (approvers: string[], by: { person?: string; admin: boolean }, shared = true) => createRunOwners({
      shared: () => shared, directRequest: () => ({ messageId: "m1" }), roomRequestMessageId: () => undefined, isRoom: () => false, onlyGroupsOf: () => approvers,
      messages: () => lines, personName: (person) => (person === TOM ? "Tom" : undefined), language: () => undefined,
    }).stopRefusal("t", by);
    const byPriya = { person: PRIYA, admin: false }, line = "Only Tom or an admin can stop this.";
    // Priya's request m1 is over: it neither lets her stop Tom's group nor keeps him from it.
    expect(refusal([TOM], byPriya)).toBe(line);
    expect(refusal([TOM], { person: TOM, admin: false })).toBeNull();
    expect(refusal([TOM], { admin: false })).toBe(line);
    expect(refusal([TOM, PRIYA], byPriya)).toBeNull();
    expect(refusal([TOM], { person: PRIYA, admin: true })).toBeNull();
    expect(refusal([TOM], byPriya, false)).toBeNull();
    expect(refusal([], byPriya)).toBeNull();
  });

  it("lets a Stop end only the groups of the person who presses it, or all for an admin", () => {
    const run = owners({ messageId: "m1" });
    expect([{ person: PRIYA, admin: false }, { person: TOM, admin: false }, { person: PRIYA, admin: true }, { admin: false }].map((by) => run.mayStopGroup("t", TOM, by))).toEqual([false, true, true, false]);
    const alone = createRunOwners({ shared: () => false, directRequest: () => undefined, roomRequestMessageId: () => undefined, isRoom: () => false, messages: () => [], personName: () => undefined, language: () => undefined });
    expect(alone.mayStopGroup("t", TOM, { admin: false })).toBe(true);
  });

  it("names the asker in the refusal", () => {
    expect(owners({ messageId: "m1" }).stopRefusal("t", { person: TOM, admin: false })).toBe("Only Priya or an admin can stop this.");
    expect(owners({ messageId: "m1" }).stopRefusal("t", { person: PRIYA, admin: false })).toBeNull();
  });
});

describe("a run a person typed, where a guest may write (GHSA follow-up)", () => {
  const owner = { name: "Priya", id: PRIYA };
  const guest = { name: "Tom", id: TOM };
  const run = { sender: owner };
  const ownerRun = { ownerProof: true };
  const typedRun = { messageId: "m1", typedLine: true as const };
  const ownerTypedRun = { ...typedRun, ownerLine: true as const };
  const build = (request: ReturnType<RunOwnersDeps["directRequest"]>, input: { guests?: boolean; sender?: ResolvedSender } = {}) => createRunOwners({
    shared: () => false, directRequest: () => request, roomRequestMessageId: () => undefined, isRoom: () => false, guests: () => input.guests ?? true,
    messages: () => [{ id: "m1", role: "user", kind: "text", ...(input.sender ? { sender: input.sender } : {}) }], personName: () => undefined, language: () => undefined,
  });

  it("queues a guest's line, a line from an app and a bot's line, and lets the writer's own line steer", () => {
    expect(typedRunArrival({ run, from: { person: true, sender: owner } })).toBe("as-today");
    expect(typedRunArrival({ run, from: { person: true, sender: guest } })).toBe("queue");
    expect(typedRunArrival({ run, from: { person: false, sender: owner } })).toBe("queue");
    expect(typedRunArrival({ run, from: { person: true } })).toBe("queue");
    expect(typedRunArrival({ run: ownerRun, from: { person: true, ownerProof: true } }), "a desktop owner has no sign-in: only their own typed line").toBe("as-today");
    expect(typedRunArrival({ run: ownerRun, from: { person: false, ownerProof: true } })).toBe("queue");
    expect(typedRunArrival({ run: ownerRun, from: { person: true, sender: guest } })).toBe("queue");
    expect(typedRunArrival({ run, from: { person: true, ownerProof: true } })).toBe("queue");
  });

  it("never matches a line with no writer to a run with no writer", () => {
    expect(typedRunArrival({ run: {}, from: { person: true } }), "two lines with no sender are not one writer's").toBe("queue");
    expect(typedRunArrival({ run: {}, from: { person: true, ownerProof: true } })).toBe("queue");
    expect(typedRunArrival({ run: ownerRun, from: { person: true } }), "a signed-in session with an empty name is not the place's owner").toBe("queue");
    expect(mayJoinTypedRun({ run: {}, writers: [{}] })).toBe(false);
  });

  it("changes nothing without a typed run or a guest", () => {
    expect(typedRunArrival({ run: null, from: { person: true, sender: guest } })).toBe("as-today");
    expect(mayJoinTypedRun({ run: null, writers: [{ sender: guest }] })).toBe(true);
  });

  it("joins waiting lines to the run only when every one is its writer's", () => {
    expect(mayJoinTypedRun({ run, writers: [{ sender: owner }, { sender: owner }] })).toBe(true);
    expect(mayJoinTypedRun({ run, writers: [{ sender: owner }, { sender: guest }] })).toBe(false);
    expect(mayJoinTypedRun({ run, writers: [{}] })).toBe(false);
    expect(mayJoinTypedRun({ run: ownerRun, writers: [{ ownerProof: true }, { ownerProof: true }] })).toBe(true);
    expect(mayJoinTypedRun({ run: ownerRun, writers: [{ ownerProof: true }, {}] })).toBe(false);
    expect(mayJoinTypedRun({ run: ownerRun, writers: [{ sender: guest }] })).toBe(false);
  });

  it("reads the run from the harness's record: a guest's line queues and may not be steered in, though no line of theirs is recorded yet", () => {
    const owners = build(typedRun, { sender: owner });
    expect(owners.typedRunning("t")).toBe(true);
    expect(owners.typedArrival("t", guest, true)).toBe("queue");
    expect(owners.typedArrival("t", owner, true)).toBe("as-today");
    expect(owners.joinRefusal("t", [guest], { person: PRIYA, admin: true })).not.toBeNull();
    expect(owners.joinRefusal("t", [owner], { person: PRIYA, admin: false })).toBeNull();
  });

  it("keeps an owner's run to the owner's proven lines, and queues an unnamed guest's line, with no sender on either", () => {
    const owners = build(ownerTypedRun);
    expect(owners.typedArrival("t", undefined, true, true), "the owner's own follow-up").toBe("as-today");
    expect(owners.typedArrival("t", undefined, true, false), "a guest whose session has no name").toBe("queue");
    expect(owners.typedArrival("t", undefined, true), "a line with no writer").toBe("queue");
    expect(owners.joinRefusal("t", [undefined], { admin: false }, [true])).toBeNull();
    expect(owners.joinRefusal("t", [undefined], { admin: false }, [false])).not.toBeNull();
    expect(owners.joinRefusal("t", [undefined], { admin: false })).not.toBeNull();
  });

  it("queues a line with no sender when the run's request line has none and carried no owner proof", () => {
    const owners = build(typedRun);
    expect(owners.typedRunning("t")).toBe(true);
    expect(owners.typedArrival("t", undefined, true, true)).toBe("queue");
    expect(owners.typedArrival("t", undefined, true, false)).toBe("queue");
  });

  it("treats a place more than one person reaches as one a guest may write in", () => {
    const none = { cloudHome: false, desktopShared: false, sharedMembership: false, hostedWorkspace: false };
    expect(guestsMayWrite(none)).toBe(false);
    expect(guestsMayWrite({ ...none, cloudHome: true })).toBe(true);
    expect(guestsMayWrite({ ...none, desktopShared: true })).toBe(true);
    expect(guestsMayWrite({ ...none, sharedMembership: true }), "a member list names guests").toBe(true);
    expect(guestsMayWrite({ ...none, hostedWorkspace: true })).toBe(true);
  });

  it("does not count a run nobody typed, an automation's, a stopped one, or a server with no guest", () => {
    for (const request of [{ messageId: "m1" }, { ...typedRun, automation: { kind: "schedule" } }, { ...typedRun, stopped: true }, undefined]) {
      const owners = build(request as ReturnType<RunOwnersDeps["directRequest"]>, { sender: owner });
      expect(owners.typedRunning("t")).toBe(false);
      expect(owners.typedArrival("t", guest, true)).toBe("as-today");
    }
    expect(build(typedRun, { guests: false, sender: owner }).typedRunning("t")).toBe(false);
  });
});

describe("a route built without the rule", () => {
  it("refuses nothing and sees no admin, as on a server one person uses", () => {
    const owners = routeRunOwners(undefined, undefined);
    const auth = { kind: "loopback" } as RequestAuth;
    expect(owners.admin(auth)).toBe(false);
    expect(owners.stopRefusal(auth, "t")).toBeNull();
    expect(owners.removeRefusal(auth, "t", { name: "Tom", id: TOM })).toBeNull();
    expect(owners.joinRefusal(auth, "t", [{ name: "Tom", id: TOM }])).toBeNull();
    expect(owners.retryRefusal(auth, "t", { name: "Tom", id: TOM })).toBeNull();
    expect(owners.decidesRetry("t")).toBe(false);
  });
});

describe("a person whose turns are confined", () => {
  const owners = (request: ReturnType<RunOwnersDeps["directRequest"]>) => createRunOwners({ shared: () => false, directRequest: () => request, roomRequestMessageId: () => undefined,
    isRoom: () => false, messages: () => [], personName: () => undefined, language: () => undefined, guests: () => true, ownRun: (threadId, person) => threadId === "open" && person === TOM });
  const tom = { name: "Tom", id: TOM }, priyas = { name: "Priya", id: PRIYA };

  it("never joins a run that isn't, also one no person's line started", () => {
    for (const request of [undefined, { messageId: "m1", automation: "schedule" }]) {
      expect(owners(request).typedArrival("open", tom, true)).toBe("queue");
      expect(owners(request).joinRefusal("open", [priyas, tom], { person: PRIYA, admin: true })).not.toBeNull();
      expect(owners(request).typedArrival("open", priyas, true)).toBe("as-today");
      expect(owners(request).joinRefusal("open", [priyas], { person: PRIYA, admin: true })).toBeNull();
      expect(owners(request).typedArrival("confined", tom, true)).toBe("as-today");
    }
  });
});
