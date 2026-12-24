import type { Bot, Group } from "@/state/store";
import { effectiveDefaultResponder, groupComposerHint } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { BOT_BUTTON, botButtonStyle, botButtonTone, type BotButton } from "@/lib/bot-button";

/** Simple mode's composer card: the field above a bar of controls. The ring strengthens while the field has focus. */
export const SIMPLE_COMPOSER = "bg-composer ps-4 pe-2.5 pt-3 pb-2 ring-1 ring-hairline hover:ring-ink/[0.2] focus-within:ring-ink/[0.3] shadow-[0_2px_8px_-1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.03),0_0_0_1px_rgb(228_228_228/0.04)] [transition:border-radius_300ms,box-shadow_150ms]";

export const SIMPLE_CARD_ONE_LINE = 82.5;

/** Simple mode's bare round controls in the bar: the +, the context meter, the mic. */
export const SIMPLE_CONTROL = "size-8 rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink active:bg-ink/[0.08]";

/** Advanced mode's quiet 28px chip in the card's bar: the Goal, approval level, place and context controls. */
export const COMPOSER_CHIP = "inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full ps-2 pe-2.5 text-[12px] font-medium leading-4 text-ink-secondary transition-colors hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.09] aria-expanded:text-ink";

/** A quiet filled pill with a word in it: Stop, and when the message goes. */
export const BAR_PILL = "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-ink/[0.08] font-medium text-ink hover:bg-ink/[0.12] aria-expanded:bg-ink/[0.12]";

export const QUIET_CALL = { fill: "color-mix(in srgb, var(--color-ink) 8%, transparent)", ink: "var(--color-ink-secondary)" };

const ROOM_FILL = { fill: "var(--color-accent)", ink: "var(--color-accent-ink)" };

/** The round call and Send button: the bot's own button, or the accent in a room. */
export function slotColors(color: Bot["color"] | undefined, room: boolean): { fill: string; ink: string; button: BotButton } {
  if (room) {
    return { ...ROOM_FILL, button: { className: "hover:brightness-110 disabled:opacity-40", style: { backgroundColor: ROOM_FILL.fill, color: ROOM_FILL.ink } } };
  }
  const own = color ?? "green";
  const tone = botButtonTone(own);
  return { fill: tone.fill, ink: tone.ink, button: { className: BOT_BUTTON, style: botButtonStyle(own) } };
}

export function composerPlaceholder({ simple, locked, approval, attaching, listening, replying, busy, group, members, jevOn, goal, botName, setupHint }: {
  simple: boolean;
  locked: boolean;
  approval: boolean;
  attaching: boolean;
  listening: boolean;
  replying: boolean;
  busy: boolean;
  group?: Group;
  members: Bot[];
  jevOn: boolean;
  goal: boolean;
  botName: string;
  setupHint: string | null | undefined;
}): string {
  if (locked) return t("composer.placeholder.locked");
  if (approval) return t("composer.placeholder.approval");
  if (attaching) return t("composer.placeholder.attaching");
  if (listening) return t("composer.placeholder.listening");
  if (replying) return t("composer.placeholder.reply");
  if (busy) return t("composer.placeholder.working", { name: group ? group.name : botName });
  if (simple) {
    if (goal) return group ? t("composer.placeholder.goal", { name: group.name }) : t("composer.placeholder.goalSolo", { name: botName });
    if (!group && setupHint) return setupHint;
    if (group && !group.dm && effectiveDefaultResponder(group, members).kind === "mentions") {
      return t("composer.placeholder.group", { name: group.name, hint: t("composer.hint.mentions") });
    }
    return t("composer.placeholder.bot", { name: group ? group.name : botName });
  }
  if (group) {
    return goal
      ? t("composer.placeholder.goal", { name: group.name })
      : t("composer.placeholder.group", { name: group.name, hint: groupComposerHint(group, members, { jevOn }) });
  }
  return setupHint ?? t(goal ? "composer.placeholder.goalSolo" : "composer.placeholder.bot", { name: botName });
}
