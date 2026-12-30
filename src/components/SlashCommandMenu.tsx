import type { RefObject } from "react";
import { FileText, GraduationCap, ListPlus, MessagesSquare, Presentation, Sheet, Sparkles, Split, Target, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { ui } from "@/lib/ui-anchor";
import type { ComposerSlashCommand, ComposerSlashCommandId } from "@/lib/composer-commands";
import type { MenuMotion } from "./MenuMotion";
import { MENU_HEADING, MENU_ITEM_SEPARATOR, MENU_KEYCAP, MENU_SHEET } from "./menu-recipe";

const ICON: Record<ComposerSlashCommandId, LucideIcon> = {
  goal: Target, learn: GraduationCap, document: FileText, sheet: Sheet, whiteboard: Presentation, burst: Split, todo: ListPlus, setup: MessagesSquare,
};

/** The composer's / list: the app's own commands, then the bot's skills, each with what it does and the word that runs it. */
export function SlashCommandMenu({ listRef, motion, commands, highlight, onPick, onHighlight }: {
  listRef: RefObject<HTMLDivElement | null>;
  motion: MenuMotion;
  commands: ComposerSlashCommand[];
  highlight: number;
  onPick: (command: ComposerSlashCommand) => void;
  onHighlight: (index: number) => void;
}) {
  if (!motion.shown) return null;
  const sections = [
    { kind: "command", title: t("composer.commands.title") },
    { kind: "skill", title: t("composer.commands.skills") },
  ].map((section) => ({ ...section, rows: commands.map((command, index) => ({ command, index })).filter(({ command }) => command.kind === section.kind) }))
    .filter((section) => section.rows.length > 0);
  return (
    <div
      ref={listRef}
      role="listbox"
      data-ui={ui("composer.commands")}
      aria-label={t("composer.commands.aria")}
      className={cn("absolute bottom-full start-0 z-20 mb-2 flex max-h-[min(440px,60vh)] w-[440px] max-w-full flex-col gap-0 overflow-x-hidden overflow-y-auto overscroll-contain", MENU_SHEET, motion.className)} {...motion.exitProps}
    >
      {sections.map((section, at) => (
        <div key={section.kind} role="group" aria-label={section.title} className="flex flex-col">
          {at > 0 && <div aria-hidden="true" className={cn(MENU_ITEM_SEPARATOR, "my-1")} />}
          <div aria-hidden="true" className={MENU_HEADING}>{section.title}</div>
          {section.rows.map(({ command, index }) => {
            const Icon = command.kind === "skill" ? Sparkles : ICON[command.id];
            return (
              <button
                key={`${command.kind}:${command.id}`}
                data-command-index={index}
                type="button"
                role="option"
                aria-selected={index === highlight}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onPick(command)}
                onMouseEnter={() => onHighlight(index)}
                className={cn("flex min-h-11 w-full shrink-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-start", index === highlight && "bg-menu-hover")}
              >
                <Icon size={16} className="mt-0.5 shrink-0 text-ink-secondary" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] leading-5 text-ink">{command.title}</span>
                  <span className="block truncate text-[12px] leading-4 text-ink-secondary" title={command.description}>{command.description}</span>
                </span>
                <kbd dir="ltr" data-command-name className={cn(MENU_KEYCAP, "mt-0.5 max-w-[45%] truncate")}>{command.label}</kbd>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
