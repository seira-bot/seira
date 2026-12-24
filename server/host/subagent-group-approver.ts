// Who may start a subagent group: the person whose own chat it was proposed in, by their own action. And what that person
// may still do there, which the server asks again for as long as the group runs.
import { atLeast } from "../../shared/bot-access.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import type { Viewer, VisibleSet } from "../bot-visibility.ts";
import { OWN_SERVER_LENDER, lendingPerson, lendingPersonKey, personKey, type DeviceSession, type OwnServer } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { PublicSession } from "../sessions.ts";
import type { BotRecord, Store } from "../store.ts";
import type { GroupAuthority } from "../subagent-groups/plan.ts";
import { LOCAL_APPROVER, type SubagentGroup } from "../subagent-groups/store.ts";
import type { UsageTrigger } from "../usage-ledger.ts";

type Chat = SubagentGroup["chat"];

/** What a person's key is read from: a request of a signed-in device, or that device as the list of sessions has it. */
export type DeviceAuth = Pick<RequestAuth & { kind: "session" }, "kind" | "scopes"> & { session: DeviceSession };

export interface GroupPersonDeps {
  /** A server of one person's own, else null. */
  ownServer(): OwnServer;
  personOf(auth: DeviceAuth): string;
  /** Whether this session is still signed in. */
  live(sessionId: string): boolean;
}

export interface GroupApproverDeps extends GroupPersonDeps {
  sees(auth: RequestAuth, threadId: string): boolean;
  /** Why this person may not answer a card of this bot in this chat, or null when they may. */
  cardRefusal(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  /** The key of the person whose own chat it is, when known. */
  chatOwner(threadId: string): string | undefined;
}

/** Whom the keys stand for. When this changes, the key of a person can change with it, or stand for someone else. */
export const groupKeysOf = (own: OwnServer): string => (own ? `own:${own.admin === null ? "" : personKey({ id: "", email: own.admin })}` : "several");

/** The key that a person's grants and approvals are stored under, or null for a request that is nobody's own action: a
 * script's access token, a local service or a session that ended. On a server of one person's own, all their full-access
 * devices are one person, and any other device is a person of its own. Where several people come, a device paired without
 * an address could be anyone's, so there each is a person of its own. */
export function createGroupPerson(deps: GroupPersonDeps) {
  return (auth: (RequestAuth & { kind: "loopback" }) | DeviceAuth): string | null => {
    if (auth.kind === "loopback" ? auth.trust === "service" : auth.session.token) return null;
    if (auth.kind === "loopback") return LOCAL_APPROVER;
    if (!deps.live(auth.session.id)) return null;
    const own = deps.ownServer();
    return own && lendingPersonKey({ ...auth.session, scopes: [...auth.scopes] }, own) === OWN_SERVER_LENDER ? LOCAL_APPROVER : deps.personOf(auth);
  };
}

export interface GroupChatOwnerDeps {
  ownServer(): OwnServer;
  /** The key of the person who opened the chat, when known. */
  starter(threadId: string): string | undefined;
  sessions(): readonly PublicSession[];
  /** Whether this key still stands for someone who may come here. */
  known(person: string): boolean;
}

/** The key of the person whose own chat this is, or undefined when nobody knows. On a server of one person's own, the chats
 * of someone who no longer comes are the owner's too. */
export function createGroupChatOwner(deps: GroupChatOwnerDeps) {
  return (threadId: string): string | undefined => {
    const starter = deps.starter(threadId), own = deps.ownServer();
    if (!own) return starter;
    return starter === undefined || lendingPerson(starter, own, deps.sessions) === OWN_SERVER_LENDER || !deps.known(starter) ? LOCAL_APPROVER : starter;
  };
}

/** The key to store as the approver, or null when this request may not approve the group. Security invariant: an admin does
 * not own a chat that someone else opened. */
export function createGroupApprover(deps: GroupApproverDeps) {
  const personOf = createGroupPerson(deps);
  return (auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null => {
    const person = personOf(auth);
    if (person === null || !deps.sees(auth, group.chat.threadId) || deps.cardRefusal(auth, group) !== null) return null;
    const owner = deps.chatOwner(group.chat.threadId);
    return owner === undefined ? (auth.scopes.includes("admin") ? person : null) : owner === person ? person : null;
  };
}

/** Whether this request may stop the group. Security invariant: like an approval, only a person's own action does, and in a
 * chat with several people only that of the person who approved it or of an admin. Before the approval it is theirs who may
 * approve it, or an admin's. */
export function createGroupStopper(deps: GroupApproverDeps) {
  const personOf = createGroupPerson(deps), approver = createGroupApprover(deps);
  return (auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat" | "approvedBy">): boolean => {
    const person = personOf(auth);
    if (person === null || !deps.sees(auth, group.chat.threadId)) return false;
    return auth.scopes.includes("admin") || (group.approvedBy === undefined ? approver(auth, group) !== null : group.approvedBy === person);
  };
}

export interface GroupPeopleDeps {
  ownServer(): OwnServer;
  /** On a Cloud home nobody sits at the server's own computer. */
  cloudHome: boolean;
  /** The key of a personal Cloud's owner, the only one who approves there. */
  cloudOwner?: string;
  /** The people who are in the team now, on a Team Cloud. */
  team(): ReadonlyArray<{ email: string; role: string }> | null;
  sessions(): readonly PublicSession[];
  signIn(): SignInAllowList;
}

/** What the person behind a key may see now, or null when they are no longer here: they left the team, they are off the
 * sign-in list, or their paired device was removed. Security invariant: a key that nothing vouches for is nobody, and so is
 * the own key of a device that counts as the owner, so that what the owner takes back is taken back everywhere. */
export function createGroupPeople(deps: GroupPeopleDeps) {
  return (person: string): Viewer | null => {
    if (person === LOCAL_APPROVER) return deps.cloudHome ? null : { kind: "all" };
    const team = deps.team();
    if (team) {
      const member = team.find(({ email }) => personKey({ id: "", email }) === person);
      return member ? { kind: member.role === "member" ? "member" : "all", email: member.email } : null;
    }
    if (deps.cloudHome) return deps.cloudOwner !== undefined && person === deps.cloudOwner ? { kind: "all" } : null;
    if (lendingPerson(person, deps.ownServer(), deps.sessions) === OWN_SERVER_LENDER) return null;
    const devices = deps.sessions().filter((session) => !session.token && personKey(session) === person);
    const list = deps.signIn();
    const listed = [...list.admins, ...list.members].find((entry) => !entry.startsWith("@") && personKey({ id: "", email: entry }) === person);
    const scopes = [...devices.flatMap((device) => device.scopes), ...(listed ? allowedScopes(listed, list) ?? [] : [])];
    if (scopes.includes("admin")) return { kind: "all" };
    const email = listed ?? devices[0]?.email;
    return scopes.length ? { kind: "member", ...(email ? { email } : {}) } : null;
  };
}

/** Whom the usage of a task is counted for, by the key that approved its group: what a turn of that person's own is counted
 * for. A key stands for the same devices here as at the approval, because the same function made it. */
export function createGroupPayer(deps: GroupPersonDeps & Pick<GroupPeopleDeps, "cloudOwner" | "team" | "sessions" | "signIn">) {
  const personOf = createGroupPerson(deps);
  return (approvedBy: string): UsageTrigger => {
    // On a server of one person's own this one key stands for all their full-access devices and for the server's own computer.
    // Which of them approved is not stored, so the row says "owner", also where a turn from their phone has the phone's name.
    if (approvedBy === LOCAL_APPROVER) return { kind: "owner" };
    // Devices of one person share a key: the one with an address names them best, then the one in use.
    const [device] = deps.sessions().filter((session) => personOf({ kind: "session", scopes: session.scopes, session }) === approvedBy)
      .sort((one, other) => Number(Boolean(other.email)) - Number(Boolean(one.email)) || other.lastSeenAt - one.lastSeenAt);
    if (!device && approvedBy === deps.cloudOwner) return { kind: "owner" };
    const { admins, members } = deps.signIn();
    // Someone who signed out meanwhile is still named by the address that lets them in.
    const email = device?.email ?? [...(deps.team() ?? []).map((member) => member.email), ...admins, ...members].find((entry) => !entry.startsWith("@") && personKey({ id: "", email: entry }) === approvedBy);
    return { kind: "user", ...(email ? { email } : {}), ...(device ? { label: device.label } : {}) };
  };
}

export interface GroupStandingDeps {
  person(key: string): Viewer | null;
  visible(viewer: Viewer): Pick<VisibleSet, "thread" | "level" | "member" | "leveled">;
  store: Pick<Store, "projectBotForTask" | "taskByThread">;
  level(bot: BotRecord, threadId: string): ApprovalMode;
  /** Whether turns of this chat run without a shell, because other people take part in it. */
  withoutShell(threadId: string): boolean;
  /** What the organization, the plan and the server allow, for everyone. */
  policy: Pick<GroupAuthority, "refusal" | "allows">;
}

/** What a group of this person may do in this chat now, apart from the models they allow. Null when the chat is gone or
 * they may no longer use it. */
export function createGroupStanding(deps: GroupStandingDeps) {
  return ({ botId, threadId }: Chat, person: string): Omit<GroupAuthority, "models"> | null => {
    const viewer = deps.person(person), bot = deps.store.projectBotForTask(botId, threadId);
    if (!viewer || !bot || !deps.store.taskByThread(botId, threadId)) return null;
    const visible = deps.visible(viewer);
    if (!visible.thread(threadId) || (visible.member && visible.leveled && !atLeast(visible.level(botId), "chat"))) return null;
    return { ...deps.policy, approvalMode: deps.level(bot, threadId), mayWrite: !deps.withoutShell(threadId) };
  };
}

export interface OnlyGroupsDeps {
  bot(threadId: string): string | undefined;
  /** A turn, a hand-off, a goal or an automation is at work in this chat. */
  works: ReadonlyArray<(threadId: string, botId: string) => boolean>;
  approversIn(threadId: string): string[];
}

/** Who approved the groups that run in a chat where nothing else runs. */
export const createOnlyGroups = ({ bot, works, approversIn }: OnlyGroupsDeps) => (threadId: string): string[] => {
  const botId = bot(threadId);
  return botId === undefined || works.some((at) => at(threadId, botId)) ? [] : approversIn(threadId);
};
