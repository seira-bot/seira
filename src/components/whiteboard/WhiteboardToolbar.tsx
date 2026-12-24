import {
  ArrowUpRight, Circle, Cloud, Database, Diamond, Eraser, Frame, Hand, Image, MousePointer2, Pencil, Shapes, Square, StickyNote, Triangle, Type, type LucideIcon,
} from "lucide-react";
import { useId } from "react";

import { WHITEBOARD_INKS } from "../../../shared/whiteboard-palette";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { inkCss, PEN_WIDTHS, SHAPE_CHOICES } from "./whiteboard-model";
import type { ShapeChoice, ToolId, ToolOptions } from "./whiteboard-model";
import { WhiteboardSwatch } from "./WhiteboardSwatch";

interface ToolDef {
  id: ToolId;
  key: string;
  icon: LucideIcon;
  label: LocaleKey;
  /** A tool that changes the whiteboard. A person who can only look sees it disabled. */
  edits: boolean;
  /** The first tool of a group: a line stands before it. */
  starts?: boolean;
  /** The tool whose options hold this one, when it has no button of its own. */
  within?: ToolId;
}

export const TOOLS: readonly ToolDef[] = [
  { id: "select", key: "v", icon: MousePointer2, label: "whiteboard.tool.select", edits: false },
  { id: "hand", key: "h", icon: Hand, label: "whiteboard.tool.hand", edits: false },
  { id: "sticky", key: "s", icon: StickyNote, label: "whiteboard.tool.sticky", edits: true, starts: true },
  { id: "shape", key: "r", icon: Shapes, label: "whiteboard.tool.shape", edits: true },
  { id: "arrow", key: "a", icon: ArrowUpRight, label: "whiteboard.tool.arrow", edits: true },
  { id: "text", key: "t", icon: Type, label: "whiteboard.tool.text", edits: true },
  { id: "pen", key: "p", icon: Pencil, label: "whiteboard.tool.pen", edits: true },
  { id: "eraser", key: "e", icon: Eraser, label: "whiteboard.tool.eraser", edits: true, within: "pen" },
  { id: "frame", key: "f", icon: Frame, label: "whiteboard.tool.frame", edits: true, starts: true },
  { id: "image", key: "i", icon: Image, label: "whiteboard.tool.image", edits: true },
] as const;

const SHAPE_ICONS: Record<ShapeChoice, LucideIcon> = { rounded: Square, ellipse: Circle, diamond: Diamond, triangle: Triangle, database: Database, cloud: Cloud };
const PANEL = "popover-surface pointer-events-auto rounded-xl p-1.5";
const CHOICE = "rounded-lg text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-accent aria-pressed:bg-ink/[0.09] aria-pressed:text-ink";

export function toolForKey(key: string): ToolId | undefined {
  return TOOLS.find((tool) => tool.key === key.toLowerCase())?.id;
}

export function toolUsable(id: ToolId, readOnly: boolean): boolean {
  const tool = TOOLS.find((one) => one.id === id)!;
  return !(tool.edits && readOnly);
}

function ShapePicker({ shape, onShape }: { shape: ShapeChoice; onShape: (shape: ShapeChoice) => void }) {
  return (
    <div role="group" aria-label={t("whiteboard.shapes")} data-wb-shapes className={cn(PANEL, "grid grid-cols-3")}>
      {SHAPE_CHOICES.map(({ kind }) => {
        const Icon = SHAPE_ICONS[kind];
        return (
          <button key={kind} type="button" data-wb-shape={kind} aria-pressed={shape === kind} onClick={() => onShape(kind)}
            className={cn(CHOICE, "flex h-16 w-20 flex-col items-center justify-center gap-1.5 text-[12px] leading-4")}>
            <Icon size={20} aria-hidden />{t(`whiteboard.shape.${kind}`)}
          </button>
        );
      })}
    </div>
  );
}

function PenOptions({ tool, options, onOptions, onTool }: { tool: ToolId; options: ToolOptions; onOptions: (patch: Partial<ToolOptions>) => void; onTool: (tool: ToolId) => void }) {
  const drawing = tool === "pen";
  const pick = (patch: Partial<ToolOptions>) => {
    onOptions(patch);
    if (!drawing) onTool("pen");
  };
  return (
    <div role="group" aria-label={t("whiteboard.penOptions")} data-wb-pen-options className={cn(PANEL, "flex items-center gap-1")}>
      {WHITEBOARD_INKS.map((ink) => (
        <WhiteboardSwatch key={ink} name={t(`whiteboard.ink.${ink}`)} color={inkCss(ink)} chosen={drawing && options.ink === ink} onPick={() => pick({ ink })} />
      ))}
      <span aria-hidden className="mx-1 h-5 w-px bg-hairline" />
      {PEN_WIDTHS.map((width, i) => {
        const name = t(`whiteboard.width.${(["thin", "medium", "thick"] as const)[i]!}`);
        return (
          <button key={width} type="button" data-wb-width={width} aria-label={name} title={name} aria-pressed={drawing && options.width === width} onClick={() => pick({ width })}
            className={cn(CHOICE, "flex size-8 items-center justify-center")}>
            <span aria-hidden className="w-4 rounded-full bg-current" style={{ height: width }} />
          </button>
        );
      })}
      <span aria-hidden className="mx-1 h-5 w-px bg-hairline" />
      <button type="button" data-wb-tool="eraser" aria-pressed={tool === "eraser"} aria-keyshortcuts="E" title={`${t("whiteboard.tool.eraser")} (E)`} onClick={() => onTool("eraser")}
        className={cn(CHOICE, "flex h-8 items-center gap-1.5 px-2 text-[13px]")}>
        <Eraser size={16} aria-hidden />{t("whiteboard.tool.eraser")}
      </button>
    </div>
  );
}

export function WhiteboardToolbar({ tool, readOnly, options, onTool, onOptions }: {
  tool: ToolId;
  readOnly: boolean;
  options: ToolOptions;
  onTool: (tool: ToolId) => void;
  onOptions: (patch: Partial<ToolOptions>) => void;
}) {
  const uid = useId();
  const open = TOOLS.find((def) => def.id === tool)?.within ?? tool;
  return (
    <div data-wb-ui className="pointer-events-none absolute inset-x-2 bottom-3 z-[1] flex cursor-default flex-col items-center gap-2 @container">
      {tool === "shape" && !readOnly && <ShapePicker shape={options.shape} onShape={(shape) => onOptions({ shape })} />}
      {open === "pen" && !readOnly && <PenOptions tool={tool} options={options} onOptions={onOptions} onTool={onTool} />}
      <div role="toolbar" aria-label={t("whiteboard.tools")} className="popover-surface pointer-events-auto flex max-w-full items-center gap-0.5 rounded-xl p-1">
        <span id={`${uid}-view`} className="sr-only">{t("whiteboard.tool.viewOnly")}</span>
        {TOOLS.filter((def) => !def.within).map((def) => {
          const usable = toolUsable(def.id, readOnly);
          const name = t(def.label);
          const Icon = def.icon;
          return (
            <div key={def.id} className="flex min-w-0 items-center gap-0.5">
              {def.starts && <span aria-hidden className="mx-0.5 h-7 w-px shrink-0 bg-hairline @min-[560px]:mx-1.5" />}
              <button type="button" data-wb-tool={def.id} aria-label={name} aria-pressed={open === def.id} aria-keyshortcuts={def.key.toUpperCase()}
                {...(usable ? {} : { "aria-disabled": true, "aria-describedby": `${uid}-view` })}
                title={usable ? `${name} (${def.key.toUpperCase()})` : t("whiteboard.tool.viewOnly")}
                onClick={() => { if (usable) onTool(def.id); }}
                className={cn(CHOICE, "flex h-9 w-9 min-w-0 flex-col items-center justify-center gap-1 @min-[440px]:h-[50px] @min-[440px]:w-[46px] @min-[560px]:w-[58px] aria-disabled:opacity-50 aria-disabled:hover:bg-transparent")}>
                <Icon size={16} aria-hidden className="shrink-0" />
                <span aria-hidden className="hidden max-w-full truncate text-[11px] leading-[14px] @min-[440px]:block">{name}</span>
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
