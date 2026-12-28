// Security invariant: on a self-hosted server that other people sign in to, a conversation a person without the admin
// scope opened, or wrote in, runs without a shell (Ask, the guest's tool set, none of this computer's own Claude or
// Codex setup), and so does all work it hands on. The bot keeps its own instructions, memory and departments: only
// the shell and the owner's setup stay out. An admin's own conversations are unchanged, and so is a server one person
// uses. A user an admin marked trusted (signIn.trusted) is not a member here: their conversations run at the bot's own
// level, as an admin's do; they keep the user scope everywhere else. The desktop app and a Cloud keep their own rules
// (shared-desktop.ts, outside-lineage.ts).
//
// This server's skills need a stricter answer than "no admin": a turn whose answer a user reads gets none of them, and
// never starts on an engine that can't leave its own out. The owner's own phone, or a device since replaced, is no
// admin either, and refusing it would lock the owner out of their own conversation, so only a person known to have
// signed in as a user counts (server-users.ts). A device nobody can name runs without a shell, on every engine.

import type { ProviderAdapter } from "../contracts.ts";
import { serverLine } from "../server-lines.ts";

type MemberEngine = Pick<ProviderAdapter["capabilities"], "guestTurns" | "hidesOwnSkills">;

/** What a user's conversation gets on an engine: nothing ("refused") where the engine's own skills would load, the
 * engine's own shell where it keeps one ("shell"), else the guest's tool set alone. */
export type MemberEngineAccess = "refused" | "shell" | "confined";

export function engineForMembers(engine: MemberEngine): MemberEngineAccess {
  if (!engine.hidesOwnSkills) return "refused";
  return engine.guestTurns === "confined" ? "confined" : "shell";
}

export interface SelfHostedMemberDeps {
  /** A self-hosted server: not the desktop app, not a Cloud home, not a hosted workspace. */
  selfHosted: boolean;
  /** The sign-in list names members (people or a domain): other people may reach this server. */
  shared(): boolean;
  /** Each person with the admin scope: a live admin device, and each admin address on the sign-in list. */
  admins(): ReadonlySet<string>;
  /** Each user an admin trusts with the bot's own level: an exact address that is still on the users list. */
  trusted(): ReadonlySet<string>;
  /** This person signed in here as a user, now or before (server-users.ts). */
  signedInAsUser(person: string): boolean;
  /** The person who opened the conversation (personKey); none for one opened in the app on this computer. */
  starter(threadId: string): string | undefined;
  /** The person behind each line a person wrote in the conversation, oldest first. */
  writers(threadId: string): readonly (string | undefined)[];
  /** The language of a line in this conversation. */
  language(threadId: string): string | undefined;
}

export function createSelfHostedMembers(deps: SelfHostedMemberDeps) {
  /** Users sign in to this self-hosted server, so what an engine gives their conversations matters (`engineForMembers`). */
  const active = (): boolean => deps.selfHosted && deps.shared();
  /** A person whose admin device is gone counts as a member, so their conversation only asks more. */
  const member = (person: string | undefined): boolean => person !== undefined && person !== "" && !deps.admins().has(person) && !deps.trusted().has(person);
  /** A member known to be a user. */
  const user = (person: string | undefined): boolean => active() && person !== undefined && deps.signedInAsUser(person) && member(person);
  const everyone = (threadId: string) => [...new Set([deps.starter(threadId), ...deps.writers(threadId)])];
  /** Their words stay in the conversation, so once a member wrote there, every later turn reads them as context. */
  const driven = (threadId: string): boolean => active() && everyone(threadId).some(member);
  /** The same for a user: they read what every turn there answers. */
  const answersUser = (threadId: string): boolean => active() && everyone(threadId).some(user);
  /** The person sending this turn is a member: their first line in someone else's conversation is not written yet. */
  const sends = (person: string | undefined): boolean => active() && member(person);
  /** Security invariant: a turn a user sends, one of a conversation they wrote in, or one doing work such a conversation
   * handed on (`handedFrom`) never starts on an engine that refuses users. The words for whoever reads that conversation,
   * or undefined when the turn may start. */
  const engineRefusal = (engine: MemberEngine, threadId: string, sender?: string, handedFrom: readonly string[] = []): string | undefined =>
    engineForMembers(engine) === "refused" && (user(sender) || [threadId, ...handedFrom].some(answersUser))
      ? serverLine(deps.language(threadId), "server.selfHosted.engineRefusal") : undefined;
  const people = (threadId: string): Set<string> =>
    new Set(everyone(threadId).filter((person): person is string => member(person)));
  /** Security invariant: who work handed on from a member's conversation opens its new conversation as, so that
   * conversation is confined by its own record, for dispatch and for every route its turns call. A user goes before a
   * member nobody can name, or the answer reaches a user from a conversation that shows none. Within each, `asker` goes
   * first, then the one who opened the source, then its first writer; that member may then answer the new conversation's cards. */
  const memberOf = (threadId: string, asker?: string): string | undefined => {
    if (!active()) return undefined;
    const members = [...(member(asker) ? [asker] : []), ...people(threadId)];
    return members.find(user) ?? members[0];
  };
  /** Security invariant: a member's turn reaches only a confined conversation (outside-lineage.ts mayReach) whose every
   * member also wrote in, or opened, the conversation it runs in, so one member's turn never reads another's words. */
  const reads = (fromThreadId: string, toThreadId: string): boolean => {
    const from = people(fromThreadId);
    return [...people(toThreadId)].every((person) => from.has(person));
  };
  return { driven, answersUser, sends, reads, member, user, active, memberOf, engineRefusal };
}
