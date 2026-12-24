import { createHash } from "node:crypto";

import type { WaNumber, WaRule } from "./numbers-config.ts";

/** What the rule says. The order of its chats or names does not count, and neither does the case of a name. */
const contentOf = ({ holder, from, mentions }: WaRule): string =>
  JSON.stringify([holder, from === undefined ? null : from.toSorted(), mentions === undefined ? null : mentions.map((name) => name.toLowerCase()).toSorted()]);

export const isSameRule = (one: WaRule, other: WaRule): boolean => contentOf(one) === contentOf(other);

/** An id for each rule of the number. A phone number is only in a hash together with the id of the number, as in the id of a chat. */
export function ruleIds({ id, rules }: Pick<WaNumber, "id" | "rules">): string[] {
  const copies = new Map<string, number>();
  return rules.map((rule) => {
    const content = contentOf(rule), copy = copies.get(content) ?? 0;
    copies.set(content, copy + 1);
    return `r_${createHash("sha256").update(`${id}\0${copy}\0${content}`).digest("hex").slice(0, 20)}`;
  });
}
