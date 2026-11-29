// A desktop app whose owner turned on "Share this computer" runs every turn as the owner's own user,
// drives the owner's own Chrome, and keeps the owner's conversations. A person the owner invited without the admin scope
// is a member here: their turns ask before each tool and only the owner or an admin approves, they never see or drive the
// owner's browser, they see only the conversations they started, and they make no routine, workflow or room.
import type { AdminActionRow } from "./admin-activity.ts";
import { memberAudience } from "./audience.ts";
import type { ThreadAudiences } from "./bot-visibility.ts";
import { personKey } from "./person-key.ts";
import { serverLine } from "./server-lines.ts";

/** The audience of a conversation the owner opened here: no person's key looks like it. */
const OWNER_AUDIENCE = memberAudience("desktop-owner");

const OWNER_BROWSER = /^\/api\/bots\/[\w-]+\/(?:browser(?:\/|$)|sign-in-cards\/[\w-]+\/save-login$)/;
const AUTOMATION = /^\/api\/(?:routines|workflows|workflow-runs)(?:\/|$)|^\/api\/groups$/;
const BOT_PROFILE = /^\/api\/bots\/[\w-]+\/profile$/;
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

/** Before the scope check: a member never reaches the owner's browser, makes no routine, workflow or room, and changes no
 * bot's name or instructions, which ride the owner's own turns. */
export function memberRequestRefusal(member: boolean, method: string, path: string, language?: string): string | null {
  if (!member) return null;
  if (OWNER_BROWSER.test(path)) return serverLine(language, "server.sharedDesktop.browserRefusal");
  if (READS.has(method.toUpperCase())) return null;
  if (AUTOMATION.test(path)) return serverLine(language, "server.sharedDesktop.automationRefusal");
  if (BOT_PROFILE.test(path)) return serverLine(language, "server.sharedDesktop.settingsRefusal");
  return null;
}

/** A member may decline a card or answer a question, never approve: engines settle a permission only on "allow". */
export function memberCardRefusal(member: boolean, behavior: string, language?: string): string | null {
  return member && behavior !== "deny" && behavior !== "answer" ? serverLine(language, "server.sharedDesktop.cardRefusal") : null;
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
    ownChatsOnly: true,
  };
}

export interface MemberTurnDeps {
  shared(): boolean;
  /** The person who opened the conversation (personKey); none for one the owner opened in the app. */
  starter(threadId: string): string | undefined;
  /** Each person with the admin scope: a live admin device, and each admin address on the sign-in list. */
  admins(): ReadonlySet<string>;
}

/** Whether a turn in this conversation is a member's: one a person without the admin scope opened. A person whose admin
 * device is gone counts as a member, so their conversation only asks more. */
export function createMemberTurns(deps: MemberTurnDeps) {
  /** Each member turn that still runs, by its generation, so it stays confined after sharing ends. */
  const held = new Map<string, string>();
  const memberStarted = (threadId: string): string | undefined => {
    const person = deps.starter(threadId);
    return person && !deps.admins().has(person) ? person : undefined;
  };
  const memberNow = (threadId: string): boolean => deps.shared() && memberStarted(threadId) !== undefined;
  const driven = (threadId: string): boolean => held.has(threadId) || memberNow(threadId);
  /** Security invariant: the one decision for a turn's engine settings and every gate on its tools. A member's turn, or one
   * that starts `confined` (work a member's conversation handed it), holds its record until `end`, so `driven` stays true. */
  const begin = (threadId: string, generation: string, confined: boolean): boolean => {
    const member = confined || memberNow(threadId);
    if (member) held.set(threadId, generation); else held.delete(threadId);
    return member;
  };
  /** `generation` undefined: whatever turn holds the conversation. */
  const end = (threadId: string, generation?: string): void => {
    if (generation === undefined || held.get(threadId) === generation) held.delete(threadId);
  };
  /** The member whose conversation this is while shared, so their news and asks stay theirs; none for the owner's. */
  const memberOf = (threadId: string): string | undefined => (deps.shared() ? memberStarted(threadId) : undefined);
  /** What a member's turn may read from other conversations: only the ones the same person started. */
  const readable = (threadId: string) => (other: string): boolean => {
    if (!driven(threadId)) return true;
    const person = memberStarted(threadId);
    return person !== undefined && deps.starter(other) === person;
  };
  return { driven, readable, memberOf, begin, end };
}

/** A member's turn leaves out what the owner of this computer set up for their own engine: their MCP servers and skills folder. */
export function memberTurnSettings<T extends { mcpFromUserConfig: boolean; userSkillsDir?: string }>(member: boolean, settings: T): T {
  if (!member) return settings;
  const kept: T = { ...settings, mcpFromUserConfig: false };
  delete kept.userSkillsDir;
  return kept;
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
