// Who may start a subagent group: the person whose own chat it was proposed in, by their own action.
import type { RequestAuth } from "../request-auth.ts";
import { LOCAL_APPROVER, type SubagentGroup } from "../subagent-groups/store.ts";

export interface GroupApproverDeps {
  sees(auth: RequestAuth, threadId: string): boolean;
  /** Why this person may not answer a card of this bot in this chat, or null when they may. */
  cardRefusal(auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null;
  /** The key of the person who opened the chat, when known. */
  starter(threadId: string): string | undefined;
  /** Whether anyone but the owner may reach this server. */
  severalPeople(): boolean;
  personOf(auth: RequestAuth & { kind: "session" }): string;
}

/** The key to store as the approver, or null when this request may not approve the group. Security invariant: a script's
 * access token and a local service are nobody's own action, and an admin does not own a chat that someone else opened. */
export function createGroupApprover(deps: GroupApproverDeps) {
  return (auth: RequestAuth, group: Pick<SubagentGroup, "id" | "chat">): string | null => {
    if (auth.kind === "loopback" ? auth.trust === "service" : auth.session.token) return null;
    if (!deps.sees(auth, group.chat.threadId) || deps.cardRefusal(auth, group) !== null) return null;
    const person = auth.kind === "session" ? deps.personOf(auth) : LOCAL_APPROVER;
    if (!deps.severalPeople()) return person;
    const starter = deps.starter(group.chat.threadId);
    return starter === undefined ? (auth.scopes.includes("admin") ? person : null) : starter === person ? person : null;
  };
}
