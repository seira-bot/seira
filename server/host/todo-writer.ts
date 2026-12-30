// Security invariant: on a self-hosted server that other people sign in to, a todo never has more than the least trusted
// person who wrote in it. Its title and its note count, and the choice of a bot with a higher approval level. It opens as
// its maker, or as a user who wrote in it and has the limits of a user's chat, and whom an admin trusts is asked at each
// start. A later change lifts no limit, an admin's neither, for the rest of the text is still the user's: only a todo
// that is back as its maker left it is its maker's again. The bot that hands out todos works at its own level, so it
// never reads such a todo: a person chooses its bot.

import type { TodoChange } from "../../shared/todo.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { TodoPerson, TodoRecord } from "../todos.ts";

type SessionAuth = RequestAuth & { kind: "session" };

export interface TodoPeopleDeps {
  /** Who a request without a sign-in is, where that is nobody. Absent: the owner. */
  nobodyKey?: string;
  actorKey(auth: SessionAuth): string;
  viewerFor(auth: RequestAuth): TodoPerson["viewer"];
  nameOf(person: string): string;
  /** Has no admin rights on this self-hosted server: a user, trusted or not, or a device. */
  user(person: string): boolean;
  /** Signed in here as a user, so it is no device of the owner's. */
  known(person: string): boolean;
  /** Their chats have a user's limits now. */
  limited(person: string): boolean;
  /** Whether bot `to` has a higher approval level than bot `from`, or than Ask without one. */
  raises(from: string | undefined, to: string): boolean;
}

export function createTodoPeople(deps: TodoPeopleDeps) {
  return {
    /** Whom a todo that this request writes works for. */
    todoPerson: (auth: RequestAuth): TodoPerson => auth.kind === "session" ? { key: deps.actorKey(auth), viewer: deps.viewerFor(auth) }
      : deps.nobodyKey ? { key: deps.nobodyKey, viewer: { kind: "member" } } : { viewer: deps.viewerFor(auth) },

    /** Records what a change of someone else's todo means, before its bot changes too. `was`: the todo before the change.
     * `botId`: its bot after it. `by`: who made it, when a person did. Returns whether a user with limits wrote in it. */
    settle(todo: TodoRecord, was: TodoRecord, botId: string | undefined, by: TodoPerson | undefined, at: number): boolean {
      const key = by?.key !== undefined && deps.user(by.key) ? by.key : undefined;
      const maker = was.person?.before ?? { title: was.title, note: was.note, botId: was.botId, person: was.person };
      const own = key === undefined || key === maker.person?.key;
      if (own) {
        if (!was.person?.before) return false;
        if (was.title === maker.title) maker.title = todo.title;
        if (was.note === maker.note) maker.note = todo.note;
        if (botId !== was.botId) maker.botId = botId;
      }
      const raised = botId !== undefined && botId !== maker.botId && deps.raises(maker.botId, botId);
      if (todo.title === maker.title && todo.note === maker.note && !raised) {
        if (botId !== maker.botId) todo.person = { ...maker.person, before: maker };
        else if (maker.person) todo.person = maker.person;
        else delete todo.person;
        delete todo.changes;
        return false;
      }
      const what: TodoChange["what"][] = [
        ...(todo.title === was.title ? [] : ["title" as const]), ...(todo.note === was.note ? [] : ["note" as const]), ...(raised && botId !== was.botId ? ["bot" as const] : []),
      ];
      const { before: _, others = [], ...person } = todo.person ?? {};
      if (own || !what.length) {
        todo.person = { ...todo.person, before: maker };
        return false;
      }
      const limited = deps.limited(key), takes = limited && !(person.key !== undefined && deps.limited(person.key));
      const opens = takes ? by! : person;
      const rest = new Set([...others, key, ...(person.key === undefined || person.key === maker.person?.key ? [] : [person.key])]);
      if (opens.key !== undefined) rest.delete(opens.key);
      todo.person = { ...opens, before: maker, ...(rest.size ? { others: [...rest] } : {}) };
      const name = deps.nameOf(key);
      todo.changes = [...(todo.changes ?? []).filter((one) => one.name !== name || !what.includes(one.what)), ...what.map((one) => ({ name, at, what: one }))];
      return limited;
    },

    /** Whom a todo's conversation opens as now, with their name when they did not make the todo. A user goes before a device
     * nobody can name, for what a user reads shows no skills. */
    opener({ person }: Pick<TodoRecord, "person">): { key?: string; name?: string } {
      if (!person?.before) return { key: person?.key };
      const maker = person.before.person?.key;
      const writers = [person.key, ...(person.others ?? []), maker].filter((one) => one !== undefined);
      const key = writers.find((one) => deps.limited(one) && deps.known(one)) ?? writers.find(deps.limited) ?? person.key;
      return { key, ...(key === undefined || key === maker ? {} : { name: deps.nameOf(key) }) };
    },

    /** No bot hands out what this person wrote, so their todos need a bot that a person chose. */
    choosesBot: (person: Pick<TodoPerson, "key"> | undefined): boolean => person?.key !== undefined && deps.limited(person.key),
  };
}

/** Everyone who wrote in a todo, by key, its maker first and the one it works for last. */
export function todoWriters(person: TodoPerson): Array<string | undefined> {
  return [...(person.before ? [person.before.person?.key] : []), ...(person.others ?? []), person.key];
}

/** What the rules for todos and their launch ask about people. */
export type TodoPeople = Pick<ReturnType<typeof createTodoPeople>, "settle" | "opener" | "choosesBot">;
