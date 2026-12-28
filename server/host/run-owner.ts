// Whoever asked owns the run, in a conversation more than one person reads on a Team Cloud (a bot's shared chats and the
// conversations opened from them, a group chat). A line from anyone else (a teammate, an app, the API, another bot) never
// steers the run, never stops it and never cuts it short to be answered first: it waits in the queue, which everyone
// there sees, and runs after as its own turn. Only the asker, or an Owner or Admin, stops it. A run no person asked for (a
// bot's own work, an app's or the API's line) is nobody's: anyone who may chat there stops it, and a person's line waits
// only until it ends. A private chat, a personal install and a My Cloud have one person, so nothing here applies there.
import type { ResolvedSender, WireTask } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { shownPersonName } from "../../shared/bot-owner.ts";
import type { WorkOrigin } from "../peer-provenance.ts";
import { serverLine } from "../server-lines.ts";

const PERSON = /^p_[\w-]{22}$/;

/** The person whose own request a run answers, or null when no person asked for it. */
export type RunAsker = { person: string; name: string } | null;

/** Who acts: their person key when they are a signed-in person, and whether they are the team's Owner or an Admin. */
export interface Actor {
  person?: string;
  admin: boolean;
}

export type ArrivalDecision = "as-today" | "queue";

export function runActorOf(auth: RequestAuth, personOf: (auth: RequestAuth & { kind: "session" }) => string): Actor {
  return auth.kind === "session" ? { person: personOf(auth), admin: auth.scopes.includes("admin") } : { admin: false };
}

/** A new line `from` a person (absent: not a person's own line) in a conversation whose run `asker` owns. */
export function arrivalDecision(input: { shared: boolean; asker: RunAsker; from?: string }): ArrivalDecision {
  if (!input.shared) return "as-today";
  return input.asker !== null && input.from !== undefined && input.from === input.asker.person ? "as-today" : "queue";
}

/** Who wrote a line where a guest may write: a signed-in person's key, or the place's proven owner with no sign-in
 * (`ownerProof`, set only from the proof a direct send carries, never from "no sender"). A line with neither has no writer,
 * so it matches nothing: two lines without a writer are not one writer's. */
export interface LineWriter { sender?: ResolvedSender; ownerProof?: boolean }

function writerKey(writer: LineWriter | undefined): string | undefined {
  if (writer?.sender?.id !== undefined) return `id:${writer.sender.id}`;
  return writer?.ownerProof === true ? "owner" : undefined;
}

const sameWriter = (a: LineWriter | undefined, b: LineWriter | undefined): boolean => {
  const key = writerKey(a);
  return key !== undefined && key === writerKey(b);
};

/** Whether a guest may write where this server runs: a desktop lent to a guest, a personal Cloud, or any place that more
 * than one person reaches (a member list, a hosted workspace). It fails closed: an unknown shared place counts. */
export function guestsMayWrite(input: { cloudHome: boolean; desktopShared: boolean; sharedMembership: boolean; hostedWorkspace: boolean }): boolean {
  return input.cloudHome || input.desktopShared || input.sharedMembership || input.hostedWorkspace;
}

/** Where a guest may write (a desktop lent to a guest, a personal Cloud), the person whose typed line a run answers keeps
 * it to themselves: a line from anyone else waits in the queue, whether or not the conversation already holds a guest's
 * words. `run`: who wrote the running request line, or null when no run answers a typed line or no guest may write (the
 * caller reads both from the same run). `from`: who writes the new line, and whether a person typed it.
 * Security invariant: it never reads the conversation, since a steer is sent before its line is recorded. */
export function typedRunArrival(input: { run: LineWriter | null; from: LineWriter & { person: boolean } }): ArrivalDecision {
  if (input.run === null) return "as-today";
  return input.from.person && sameWriter(input.run, input.from) ? "as-today" : "queue";
}

/** Waiting lines join a typed run in such a place only when every one has a writer, and the run's own. */
export function mayJoinTypedRun(input: { run: LineWriter | null; writers: ReadonlyArray<LineWriter> }): boolean {
  if (input.run === null) return true;
  return input.writers.every((writer) => sameWriter(input.run!, writer));
}

export function mayStop(input: { shared: boolean; asker: RunAsker; by: Actor }): boolean {
  const { shared, asker, by } = input;
  return !shared || asker === null || by.admin || by.person === asker.person;
}

/** A waiting line is its writer's to remove; one no person wrote, an Owner's or Admin's. */
export function mayRemoveQueued(input: { shared: boolean; sender?: ResolvedSender; by: Actor }): boolean {
  const { shared, sender, by } = input;
  if (!shared) return true;
  const writer = sender?.id && PERSON.test(sender.id) ? sender.id : undefined;
  return writer ? writer === by.person : by.admin;
}

/** A request is its writer's to run again; an Owner or Admin runs anyone's again, and anyone one no person wrote. */
export function mayRetry(input: { shared: boolean; sender?: ResolvedSender; by: Actor }): boolean {
  const { shared, sender, by } = input;
  return !shared || !sender?.id || by.admin || sender.id === by.person;
}

/** Waiting lines join the running turn only when every one is the asker's own and the asker adds them. */
export function mayJoinRun(input: { shared: boolean; asker: RunAsker; senders: ReadonlyArray<ResolvedSender | undefined>; by: Actor }): boolean {
  const { shared, asker, senders, by } = input;
  if (!shared) return true;
  return asker !== null && by.person === asker.person && senders.every((sender) => sender?.id === asker.person);
}

type Line = { id: string; role: string; kind: string; peerAsk?: unknown; relayed?: boolean; aside?: boolean; via?: string; sender?: ResolvedSender };

/** A person's own line, as the server recorded it: never a bot's, a relay's, an aside or one sent through the API. */
function linePerson(line: Line | undefined): RunAsker {
  if (!line || line.role !== "user" || line.kind !== "text" || line.peerAsk || line.relayed || line.aside || line.via === "api") return null;
  const person = line.sender?.id;
  return person && PERSON.test(person) ? { person, name: line.sender!.name } : null;
}

export interface RunOwnersDeps {
  /** More than one person reads this conversation: a Team Cloud conversation that is not someone's private one. */
  shared(threadId: string): boolean;
  /** The one-on-one conversation's running request (index.ts directRequestOwners). */
  directRequest(threadId: string): { messageId?: string; stopped?: boolean; automation?: unknown; origin?: WorkOrigin; typedLine?: true; ownerLine?: true } | undefined;
  /** The person's line the group chat's live run answers, if one does. */
  roomRequestMessageId(threadId: string): string | undefined;
  isRoom(threadId: string): boolean;
  /** Who approved the subagent groups that run in this chat while nothing else runs there. Absent: none does. */
  onlyGroupsOf?(threadId: string): readonly string[];
  messages(threadId: string): readonly Line[];
  personName(person: string): string | undefined;
  language(threadId: string): string | undefined;
  /** A guest may write here: a desktop lent to a guest, or a personal Cloud. Absent: no. */
  guests?(): boolean;
  /** This person's line needs a run of its own here: their turns are confined, and this conversation's runs are not. */
  ownRun?(threadId: string, person: string | undefined): boolean;
}

export function createRunOwners(deps: RunOwnersDeps) {
  const lineAsker = (threadId: string, messageId: string | undefined): RunAsker =>
    messageId ? linePerson(deps.messages(threadId).find((line) => line.id === messageId)) : null;

  const named = (owner: RunAsker): RunAsker => owner && { person: owner.person, name: shownPersonName(deps.personName(owner.person) ?? owner.name) };

  /** A routine, a webhook or an app's event runs nobody's request; work handed on for a person runs theirs. */
  const asker = (threadId: string): RunAsker => named(askerOf(threadId));
  const askerOf = (threadId: string): RunAsker => {
    if (deps.isRoom(threadId)) return lineAsker(threadId, deps.roomRequestMessageId(threadId));
    const request = deps.directRequest(threadId);
    if (!request || request.stopped || request.automation !== undefined) return null;
    const own = lineAsker(threadId, request.messageId);
    if (own) return own;
    const handedFor = request.origin?.kind === "user" ? request.origin.person : undefined;
    return handedFor ? { person: handedFor, name: handedFor } : null;
  };

  /** Whose work a Stop here would end. The last request stays known after its run, so it says nothing where only groups run. */
  const stopOwner = (threadId: string, by: Actor): RunAsker => {
    const approvers = deps.onlyGroupsOf?.(threadId) ?? [];
    if (!approvers.length) return asker(threadId);
    const person = approvers.find((approver) => approver === by.person) ?? approvers[0]!;
    return named({ person, name: person });
  };

  /** The run that answers a line a person typed, and who wrote that line; null when none does (a bot's own work, an
   * automation, a hand-off, an API line). A group chat's run counts when it answers a person's own line. Null also
   * when no guest may write here, so a caller that gets a run has both facts. */
  const typedRun = (threadId: string): LineWriter | null => {
    if (!deps.guests?.()) return null;
    if (deps.isRoom(threadId)) {
      const line = deps.roomRequestMessageId(threadId);
      const found = line ? deps.messages(threadId).find((one) => one.id === line) : undefined;
      return linePerson(found) ? { sender: found!.sender } : null;
    }
    const request = deps.directRequest(threadId);
    if (!request || request.stopped || request.automation !== undefined || request.typedLine !== true) return null;
    const line = deps.messages(threadId).find((one) => one.id === request.messageId);
    return line?.role === "user" && !line.peerAsk && !line.relayed ? { sender: line.sender, ownerProof: request.ownerLine === true } : null;
  };

  return {
    shared: deps.shared,
    asker,
    /** Whether this conversation's live run answers a line a person typed where a guest may write. */
    typedRunning: (threadId: string): boolean => typedRun(threadId) !== null,
    /** A new line while a typed run goes on, where a guest may write: as today, or into the queue, never into the run. */
    typedArrival(threadId: string, sender: ResolvedSender | undefined, person: boolean, ownerProof = false): ArrivalDecision {
      if (deps.ownRun?.(threadId, sender?.id)) return "queue";
      return typedRunArrival({ run: typedRun(threadId), from: { person, sender, ownerProof } });
    },
    /** A waiting line's writer as the chat names them, where several people write; nothing elsewhere. */
    shownSender(threadId: string, sender: ResolvedSender): ResolvedSender | undefined {
      return deps.shared(threadId) ? { ...sender, name: shownPersonName((sender.id && deps.personName(sender.id)) || sender.name) } : undefined;
    },
    /** The conversation's wire field naming whose request runs, while it works where several people write. */
    askedBy(task: { threadId: string; busy?: boolean }): Pick<WireTask, "askedBy"> {
      const owner = task.busy && deps.shared(task.threadId) ? asker(task.threadId) : null;
      return owner ? { askedBy: { name: owner.name, id: owner.person } } : {};
    },
    /** A new line while this conversation's run goes on: as today, or into the queue behind it. */
    arrival(threadId: string, sender: ResolvedSender | undefined, ownLine: boolean): ArrivalDecision {
      if (!deps.shared(threadId)) return "as-today";
      return arrivalDecision({ shared: true, asker: asker(threadId), from: ownLine ? sender?.id : undefined });
    },
    /** The sentence someone who may not stop this conversation's run reads, or null when they may. */
    stopRefusal(threadId: string, by: Actor): string | null {
      const shared = deps.shared(threadId);
      const owner = shared ? stopOwner(threadId, by) : null;
      return mayStop({ shared, asker: owner, by }) ? null : serverLine(deps.language(threadId), "server.runOwner.onlyAskerStops", { name: owner!.name });
    },
    /** Where several read, the running request's asker: their own line added to it goes ahead of everyone else's waiting
     * lines, as it does in a private chat. */
    askerFirst(threadId: string): string | undefined {
      return deps.shared(threadId) ? asker(threadId)?.person : undefined;
    },
    /** Whether this person's Stop also ends a subagent group that `approver` started in this conversation. */
    mayStopGroup(threadId: string, approver: string, by: Actor): boolean {
      return mayStop({ shared: deps.shared(threadId), asker: { person: approver, name: approver }, by });
    },
    removeRefusal(threadId: string, sender: ResolvedSender | undefined, by: Actor): string | null {
      return mayRemoveQueued({ shared: deps.shared(threadId), sender, by }) ? null : serverLine(deps.language(threadId), "server.runOwner.notYourQueued");
    },
    /** `ownerProofs[i]`: line `i` was sent with the place's owner proof, with no sign-in to name it. */
    joinRefusal(threadId: string, senders: ReadonlyArray<ResolvedSender | undefined>, by: Actor, ownerProofs: ReadonlyArray<boolean> = []): string | null {
      const shared = deps.shared(threadId);
      const typedOk = !senders.some((sender) => deps.ownRun?.(threadId, sender?.id)) && mayJoinTypedRun({ run: typedRun(threadId), writers: senders.map((sender, at) => ({ sender, ownerProof: ownerProofs[at] === true })) });
      return typedOk && mayJoinRun({ shared, asker: shared ? asker(threadId) : null, senders, by }) ? null : serverLine(deps.language(threadId), "server.runOwner.waitsItsTurn");
    },
    /** The sentence someone who may not run this request again reads, or null when they may. */
    retryRefusal(threadId: string, sender: ResolvedSender | undefined, by: Actor): string | null {
      if (mayRetry({ shared: deps.shared(threadId), sender, by })) return null;
      return serverLine(deps.language(threadId), "server.runOwner.onlyAskerRetries", { name: shownPersonName(deps.personName(sender!.id!) ?? sender!.name) });
    },
  };
}

export type RunOwners = ReturnType<typeof createRunOwners>;

export type RouteRunOwners = Pick<RunOwners, "shared" | "stopRefusal" | "removeRefusal" | "joinRefusal" | "retryRefusal">;

/** The rule as a route asks it, by the request's sign-in. A route built without it (a server one person uses, or a
 * route's own test) refuses nothing and sees no admin, so nothing changes there. */
export function routeRunOwners(owners: RouteRunOwners | undefined, actorOf: ((auth: RequestAuth) => Actor) | undefined) {
  const by = (auth: RequestAuth): Actor => actorOf?.(auth) ?? { admin: false };
  return {
    actor: by,
    admin: (auth: RequestAuth) => by(auth).admin,
    /** Where several people write, who wrote a request decides who runs it again or rewords it, not who opened the conversation. */
    decidesRetry: (threadId: string) => owners?.shared(threadId) ?? false,
    stopRefusal: (auth: RequestAuth, threadId: string) => owners?.stopRefusal(threadId, by(auth)) ?? null,
    removeRefusal: (auth: RequestAuth, threadId: string, sender: ResolvedSender | undefined) => owners?.removeRefusal(threadId, sender, by(auth)) ?? null,
    joinRefusal: (auth: RequestAuth, threadId: string, senders: ReadonlyArray<ResolvedSender | undefined>, ownerProofs?: ReadonlyArray<boolean>) => owners?.joinRefusal(threadId, senders, by(auth), ownerProofs) ?? null,
    retryRefusal: (auth: RequestAuth, threadId: string, sender: ResolvedSender | undefined) => owners?.retryRefusal(threadId, sender, by(auth)) ?? null,
  };
}
