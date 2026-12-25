import type { VisibleSet } from "../bot-visibility.ts";
import { sectionKey, type Store } from "../store.ts";

/** Security invariant: a paired device changes a whole department only when its person sees all of it: every bot in it,
 * every manager of it and every group. A department that fails is answered like one that does not exist. */
export function departmentInView(
  store: Pick<Store, "bots" | "groups" | "sections">,
  visible: Pick<VisibleSet, "bot" | "group" | "sections">,
  section: string,
): boolean {
  const unseenBot = store.bots.some((bot) =>
    (sectionKey(bot.section) === section || bot.managedSections?.some((name) => sectionKey(name) === section))
    && (bot.hidden || bot.movedTo || !visible.bot(bot.id)));
  const unseenGroup = store.groups.some((group) => sectionKey(group.section) === section && !visible.group(group.id));
  return !unseenBot && !unseenGroup && visible.sections(store.sections).includes(section);
}
