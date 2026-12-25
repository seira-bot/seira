// Who a line and a request are, on a server that is no team's: its owner, whatever they write from, or someone else who
// signed in. Security: a bot's shell on a Cloud arrives as loopback and is nobody, and where two admins may sign in each
// address and each paired device stays its own person, so one's notifications never reach the other.
import type { VisibleSet } from "../bot-visibility.ts";
import { ownServerSession } from "../own-home.ts";
import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { Message } from "../store.ts";

export const PLACE_OWNER = "owner";

type SessionAuth = Extract<RequestAuth, { kind: "session" }>;
export type PersonView = Pick<VisibleSet, "bot" | "thread">;

export interface PlacePeopleDeps {
  cloud: boolean;
  hosted: boolean;
  /** Others are on the sign-in list. */
  shared(): boolean;
  admins(): readonly string[];
  /** On someone's Cloud: this key is its owner's. */
  cloudOwner(person: string): boolean;
  sessions: Pick<SessionRegistry, "list" | "record">;
  visible(auth: RequestAuth): PersonView;
}

const SEES_ALL: PersonView = { bot: () => true, thread: () => true };

export function createPlacePeople(deps: PlacePeopleDeps) {
  const managed = deps.cloud || deps.hosted;

  function ofSession(auth: SessionAuth): string {
    const { session } = auth;
    if (deps.cloud) return auth.scopes.includes("admin") ? PLACE_OWNER : personKey(session);
    if (deps.hosted) return personKey(session);
    const admins = deps.admins();
    const unlisted = Boolean(session.email) && admins.length === 0 && deps.shared();
    const own = !unlisted && ownServerSession({ managed: false, shared: false, admins }, { email: session.email, scopes: auth.scopes, ...(session.token ? { token: true as const } : {}) });
    return own ? PLACE_OWNER : personKey(session);
  }

  const of = (auth: RequestAuth): string | null =>
    auth.kind === "session" ? ofSession(auth) : managed || auth.trust === "service" ? null : PLACE_OWNER;

  function live(): SessionAuth[] {
    return deps.sessions.list().flatMap(({ id }) => {
      const session = deps.sessions.record(id);
      return session ? [{ kind: "session" as const, session, via: "bearer" as const, scopes: session.scopes }] : [];
    });
  }

  /** The lines and people of one moment. The sessions are read at most once, however many lines are asked about. */
  function reading() {
    let sessions: SessionAuth[] | undefined;
    const now = () => (sessions ??= live());
    const known = new Map<string, string>();

    function ofSender(id: string): string {
      if (deps.cloud) return deps.cloudOwner(id) ? PLACE_OWNER : id;
      if (deps.hosted) return id;
      const admins = deps.admins();
      if (admins.length === 1 && !admins[0]!.startsWith("@") && personKey({ id: "", email: admins[0]! }) === id) return PLACE_OWNER;
      const device = now().find((auth) => personKey(auth.session) === id);
      return device ? ofSession(device) : id;
    }

    return {
      /** Who wrote a person's line; null when nobody here can be named for it. */
      ofLine(line: Pick<Message, "sender">): string | null {
        if (!line.sender) return managed ? null : PLACE_OWNER;
        const id = line.sender.id;
        if (!id) return null;
        const person = known.get(id) ?? ofSender(id);
        known.set(id, person);
        return person;
      },
      /** What a person may see now, through any session of theirs; null for someone with none. */
      view(person: string): PersonView | null {
        if (person === PLACE_OWNER) return SEES_ALL;
        const views = now().filter((auth) => ofSession(auth) === person).map((auth) => deps.visible(auth));
        if (!views.length) return null;
        return { bot: (id) => views.some((view) => view.bot(id)), thread: (id) => views.some((view) => view.thread(id)) };
      },
    };
  }

  return { of, reading };
}
