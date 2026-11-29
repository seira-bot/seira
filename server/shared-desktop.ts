// A desktop app whose owner turned on "Share this computer" runs every turn as the owner's own user,
// drives the owner's own Chrome, and keeps the owner's conversations. A person the owner invited without the admin scope
// is a member here: their turns ask before each tool and only the owner or an admin approves, they never see or drive the
// owner's browser, they see only the conversations they started, and they make no routine, workflow or room.
import type { AdminActionRow } from "./admin-activity.ts";
import { memberAudience } from "./audience.ts";
import type { ThreadAudiences } from "./bot-visibility.ts";
import { personKey } from "./person-key.ts";

export const MEMBER_CARD_REFUSAL = "Only this computer's owner or an admin can approve this.";
export const MEMBER_BROWSER_REFUSAL = "Only this computer's owner or an admin can see or use its browser.";
export const MEMBER_AUTOMATION_REFUSAL = "Only this computer's owner or an admin can set up routines, workflows and rooms here.";
/** What a member's confined turn and its engine refusal say; the engine reads it too. */
export const MEMBER_CONFINED_WHY = "Someone this computer's owner invited started this conversation, so this bot asks before it uses a tool, and only the owner or an admin can approve.";

/** The audience of a conversation the owner opened here: no person's key looks like it. */
const OWNER_AUDIENCE = memberAudience("desktop-owner");

const OWNER_BROWSER = /^\/api\/bots\/[\w-]+\/(?:browser(?:\/|$)|sign-in-cards\/[\w-]+\/save-login$)/;
const AUTOMATION = /^\/api\/(?:routines|workflows|workflow-runs)(?:\/|$)|^\/api\/groups$/;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

type Scoped = { kind: string; scopes: readonly string[] };

/** A signed-in session without the admin scope, while the owner shares this computer. A device paired without an address
 * counts too. */
export function sharedDesktopMember(shared: boolean, auth: Scoped): boolean {
  return shared && auth.kind === "session" && !auth.scopes.includes("admin");
}

/** Where Settings → People puts a desktop app: a server with a sign-in list while it is shared, else the app's own computer. */
export function desktopPeoplePlace(shared: boolean): "desktop" | "server" {
  return shared ? "server" : "desktop";
}

/** Before the scope check: a member never reaches the owner's browser, and makes no routine, workflow or room. */
export function memberRequestRefusal(member: boolean, method: string, path: string): string | null {
  if (!member) return null;
  if (OWNER_BROWSER.test(path)) return MEMBER_BROWSER_REFUSAL;
  if (!READS.has(method.toUpperCase()) && AUTOMATION.test(path)) return MEMBER_AUTOMATION_REFUSAL;
  return null;
}

/** A member may decline a card or answer a question, never approve: engines settle a permission only on "allow". */
export function memberCardRefusal(member: boolean, behavior: string): string | null {
  return member && behavior !== "deny" && behavior !== "answer" ? MEMBER_CARD_REFUSAL : null;
}

/** How a member sees conversations: theirs when they started them, every other one as the owner's, and no room at all. A
 * member without an address cannot be told apart from another member, so they see none. */
export function memberAudiences(email: string | undefined, starter: (threadId: string) => string | undefined): ThreadAudiences {
  const address = email?.trim();
  return {
    of: (threadId) => {
      const person = starter(threadId);
      return person ? memberAudience(person) : OWNER_AUDIENCE;
    },
    person: address ? personKey({ id: "", email: address }) : null,
    routineHome: () => "desktop-owner",
    noRooms: true,
  };
}

export interface MemberTurnDeps {
  shared(): boolean;
  /** The person who opened the conversation (personKey); none for one the owner opened in the app. */
  starter(threadId: string): string | undefined;
  /** Each person with the admin scope: a live admin device, and each admin address on the sign-in list. */
  admins(): ReadonlySet<string>;
  /** A turn that started confined and still runs, so it stays confined after sharing ends. */
  held(threadId: string): boolean;
}

/** Whether a turn in this conversation is a member's: one a person without the admin scope opened. A person whose admin
 * device is gone counts as a member, so their conversation only asks more. */
export function createMemberTurns(deps: MemberTurnDeps) {
  const memberStarted = (threadId: string): string | undefined => {
    const person = deps.starter(threadId);
    return person && !deps.admins().has(person) ? person : undefined;
  };
  const driven = (threadId: string): boolean => deps.held(threadId) || (deps.shared() && memberStarted(threadId) !== undefined);
  /** What a member's turn may read from other conversations: only the ones the same person started. */
  const readable = (threadId: string) => (other: string): boolean => {
    if (!driven(threadId)) return true;
    const person = memberStarted(threadId);
    return person !== undefined && deps.starter(other) === person;
  };
  return { driven, readable };
}

/** The admin audit row for a sign-in while the owner shares this computer. */
export function sharedSignInRow(session: { id: string; email?: string; scopes: readonly string[]; label?: string }): Omit<AdminActionRow, "at"> {
  const label = session.label ?? session.email ?? session.id;
  return {
    category: "session", action: "session.sign-in",
    target: { kind: "session", id: session.id, name: session.email ?? label },
    after: { ...(session.email ? { email: session.email } : {}), scopes: [...session.scopes] },
    actor: { kind: "session", sessionId: session.id, label, ...(session.email ? { email: session.email } : {}) },
  };
}
