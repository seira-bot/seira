// The routine behind a repeating todo, for the person whose request changes the todo. Nobody else's request reaches one:
// a bot's turn has no person here, so it is refused.
import { CLOUD_NOBODY_KEY } from "../cloud-sharing.ts";
import type { createCloudRoutineAuthors } from "../cloud-lending.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine, RoutineInput, RoutineManager } from "../routines.ts";
import { TodoError, type TodoRoutines } from "./todos-host.ts";

type Refusal = { status: number; error: string } | null;

export interface TodoRoutinesDeps {
  /** index.ts's routines, made after this host. */
  routines(): Pick<RoutineManager, "listRoutines" | "create"> | null;
  authors(): Pick<ReturnType<typeof createCloudRoutineAuthors>, "authored" | "record" | "recorded" | "writer" | "wrote"> | null;
  /** Why this person may not change this routine. `writer`: who wrote it, for one that is gone. */
  editRefusal(auth: RequestAuth, routine: Routine | undefined, writer?: string): string | null;
  bodyRefusal(auth: RequestAuth, body: unknown, existing?: Routine): Refusal;
  create(auth: RequestAuth, body: unknown): Routine;
  update(auth: RequestAuth, id: string, body: unknown): Routine | null;
  remove(id: string): boolean;
  withWriter<T>(writer: string, work: () => T): T;
}

export function createTodoRoutines(deps: TodoRoutinesDeps) {
  let current: RequestAuth | null = null;
  const person = (refused: string): RequestAuth => {
    if (!current) throw new TodoError(403, refused);
    return current;
  };
  const find = (id: string) => deps.routines()?.listRoutines().find((candidate) => candidate.id === id);
  const refuse = (refused: Refusal | string): void => {
    if (refused) throw typeof refused === "string" ? new TodoError(403, refused) : new TodoError(refused.status, refused.error);
  };

  const routines: TodoRoutines = {
    create(input) {
      const auth = person("Only you can set up a repeating job. Ask for it in the chat so you can confirm it.");
      refuse(deps.bodyRefusal(auth, input));
      return deps.create(auth, input);
    },
    update(id, patch) {
      const auth = person("Only you can change a repeating job."), existing = find(id);
      refuse(deps.editRefusal(auth, existing) ?? deps.bodyRefusal(auth, patch, existing));
      return deps.update(auth, id, patch);
    },
    remove(id) {
      const auth = person("Only you can remove a repeating job."), routine = find(id);
      refuse(deps.editRefusal(auth, routine));
      if (!routine) return null;
      const authors = deps.authors(), owners = authors?.authored(id, routine) === true;
      // A record that no longer matches means someone else changed what it runs, so it comes back as nobody's.
      const writer = !owners && authors?.recorded(id) ? undefined : authors?.writer(id);
      return deps.remove(id) ? { routine, ...(writer === undefined ? {} : { writer }), ...(owners ? { owners } : {}) } : null;
    },
    /** Security invariant: the routine comes back as its writer's, never as that of the person who asks for it back, and
     * into the same chat: with neither it would get someone else's rights, or show a private routine to the team. */
    restore({ routine, writer, owners }) {
      const auth = person("Only you can set up a repeating job.");
      refuse(deps.editRefusal(auth, routine, writer));
      const back = deps.withWriter(writer ?? CLOUD_NOBODY_KEY, () => deps.routines()!.create(routine as RoutineInput));
      const authors = deps.authors();
      if (owners) authors?.record(back.id, back);
      if (writer !== undefined) authors?.wrote(back.id, writer);
      return back;
    },
  };

  return {
    routines: (): TodoRoutines | null => (deps.routines() ? routines : null),
    /** Runs `work` for the person behind this request. `work` must not wait: the next request has another person. */
    withPerson<T>(auth: RequestAuth, work: () => T): T {
      const before = current;
      current = auth;
      try { return work(); } finally { current = before; }
    },
    refusal: (auth: RequestAuth, id: string): string | null => deps.editRefusal(auth, find(id)),
  };
}

