// Security invariant: on a self-hosted server that other people sign in to, a conversation a person without the admin
// scope opened, or wrote in, runs without a shell (Ask, the guest's tool set, none of this computer's own Claude or
// Codex setup), and so does all work it hands on. The bot keeps its own instructions, memory and departments: only
// the shell and the owner's setup stay out. An admin's own conversations are unchanged, and so is a server one
// person uses. A user an admin marked trusted (signIn.trusted) is not a member here: their conversations run at the
// bot's own level, as an admin's do; they keep the user scope everywhere else. The desktop app and a Cloud keep their own rules (shared-desktop.ts, outside-lineage.ts).

export interface SelfHostedMemberDeps {
  /** A self-hosted server: not the desktop app, not a Cloud home, not a hosted workspace. */
  selfHosted: boolean;
  /** The sign-in list names members (people or a domain): other people may reach this server. */
  shared(): boolean;
  /** Each person with the admin scope: a live admin device, and each admin address on the sign-in list. */
  admins(): ReadonlySet<string>;
  /** Each user an admin trusts with the bot's own level: an exact address that is still on the users list. */
  trusted(): ReadonlySet<string>;
  /** The person who opened the conversation (personKey); none for one opened in the app on this computer. */
  starter(threadId: string): string | undefined;
  /** The person behind each line a person wrote in the conversation, oldest first. */
  writers(threadId: string): readonly (string | undefined)[];
}

export function createSelfHostedMembers(deps: SelfHostedMemberDeps) {
  /** A person whose admin device is gone counts as a member, so their conversation only asks more. */
  const member = (person: string | undefined): boolean => person !== undefined && person !== "" && !deps.admins().has(person) && !deps.trusted().has(person);
  /** Their words stay in the conversation, so once a member wrote there, every later turn reads them as context. */
  const driven = (threadId: string): boolean =>
    deps.selfHosted && deps.shared() && (member(deps.starter(threadId)) || deps.writers(threadId).some(member));
  /** Users sign in to this self-hosted server, so their conversations run without a shell where the engine can. */
  const active = (): boolean => deps.selfHosted && deps.shared();
  /** The person sending this turn is a member: their first line in someone else's conversation is not written yet. */
  const sends = (person: string | undefined): boolean => deps.selfHosted && deps.shared() && member(person);
  /** Security invariant: a member's line never joins a run that started before their first line here, since that run may
   * have a shell. */
  const ownRun = (threadId: string, person: string | undefined): boolean => sends(person) && !driven(threadId);
  const people = (threadId: string): Set<string> =>
    new Set([deps.starter(threadId), ...deps.writers(threadId)].filter((person): person is string => member(person)));
  /** Security invariant: who work handed on from a member's conversation opens its new conversation as, so that
   * conversation is confined by its own record, for dispatch and for every route its turns call. People sets insert in
   * order and the starter comes first, so with several members it is the one who opened the source, else its first writer;
   * that member may then answer the new conversation's cards. */
  const memberOf = (threadId: string): string | undefined => (driven(threadId) ? [...people(threadId)][0] : undefined);
  /** Security invariant: a member's turn reaches only a confined conversation (outside-lineage.ts mayReach) whose every
   * member also wrote in, or opened, the conversation it runs in, so one member's turn never reads another's words. */
  const reads = (fromThreadId: string, toThreadId: string): boolean => {
    const from = people(fromThreadId);
    return [...people(toThreadId)].every((person) => from.has(person));
  };
  return { driven, sends, ownRun, reads, member, active, memberOf };
}
