// Who may start a subagent group: the person whose own chat it was proposed in, by their own action. And what that person
// may still do there, which the server asks again for as long as the group runs.
import { atLeast } from "../../shared/bot-access.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import type { Viewer, VisibleSet } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { PublicSession } from "../sessions.ts";
import type { BotRecord, Store } from "../store.ts";
import type { GroupAuthority } from "../subagent-groups/plan.ts";
import { LOCAL_APPROVER, type SubagentGroup } from "../subagent-groups/store.ts";

type Chat = SubagentGroup["chat"];

export interface GroupPersonDeps {
  /** Whether anyone but the owner may reach this server. */
  severalPeople(): boolean;
  personOf(auth: RequestAuth & { kind: "session" }): string;
}

export interface GroupApproverDeps extends GroupPersonDeps {
  sees(auth: RequestAuth, threadId: string): boolean;
  /** Why this person may not answer a card of this bot in this chat, or null when they may. */
  cardRefusal(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  /** The key of the person who opened the chat, when known. */
  starter(threadId: string): string | undefined;
}

/** The key that a person's grants and approvals are stored under, or null for a request that is nobody's own action: a
 * script's access token or a local service. Where only the owner comes, all their devices are one person. Where several
 * people come, a device paired without an address could be anyone's, so each stays a person of its own. */
export function createGroupPerson(deps: GroupPersonDeps) {
  return (auth: RequestAuth): string | null => {
    if (auth.kind === "loopback" ? auth.trust === "service" : auth.session.token) return null;
    return auth.kind === "session" && deps.severalPeople() ? deps.personOf(auth) : LOCAL_APPROVER;
  };
}

/** The key to store as the approver, or null when this request may not approve the group. Security invariant: an admin does
 * not own a chat that someone else opened. */
export function createGroupApprover(deps: GroupApproverDeps) {
  const personOf = createGroupPerson(deps);
  return (auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null => {
    const person = personOf(auth);
    if (person === null || !deps.sees(auth, group.chat.threadId) || deps.cardRefusal(auth, group) !== null) return null;
    if (!deps.severalPeople()) return person;
    const starter = deps.starter(group.chat.threadId);
    return starter === undefined ? (auth.scopes.includes("admin") ? person : null) : starter === person ? person : null;
  };
}

export interface GroupPeopleDeps {
  /** On a Cloud home nobody sits at the server's own computer. */
  cloudHome: boolean;
  /** The key of a personal Cloud's owner, the only one who approves there. */
  cloudOwner?: string;
  /** The people who are in the team now, on a Team Cloud. */
  team(): ReadonlyArray<{ email: string; role: string }> | null;
  sessions(): ReadonlyArray<Pick<PublicSession, "id" | "email" | "scopes" | "token">>;
  signIn(): SignInAllowList;
}

/** What the person behind a key may see now, or null when they are no longer here: they left the team, they are off the
 * sign-in list, or their paired device was removed. Security invariant: a key that nothing vouches for is nobody. */
export function createGroupPeople(deps: GroupPeopleDeps) {
  return (person: string): Viewer | null => {
    if (person === LOCAL_APPROVER) return deps.cloudHome ? null : { kind: "all" };
    const team = deps.team();
    if (team) {
      const member = team.find(({ email }) => personKey({ id: "", email }) === person);
      return member ? { kind: member.role === "member" ? "member" : "all", email: member.email } : null;
    }
    if (deps.cloudHome) return deps.cloudOwner !== undefined && person === deps.cloudOwner ? { kind: "all" } : null;
    const devices = deps.sessions().filter((session) => !session.token && personKey(session) === person);
    const list = deps.signIn();
    const listed = [...list.admins, ...list.members].find((entry) => !entry.startsWith("@") && personKey({ id: "", email: entry }) === person);
    const scopes = [...devices.flatMap((device) => device.scopes), ...(listed ? allowedScopes(listed, list) ?? [] : [])];
    if (scopes.includes("admin")) return { kind: "all" };
    const email = listed ?? devices[0]?.email;
    return scopes.length ? { kind: "member", ...(email ? { email } : {}) } : null;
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
