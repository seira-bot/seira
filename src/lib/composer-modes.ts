import type { LocaleKey } from "@/locales";
import { BUILT_IN_SLASH_COMMANDS } from "../../shared/skill-command";
import type { ChannelMode } from "./drafts";

/** A mode of the message box: its chip shows while it is on, and it holds for one message. */
export type ComposerMode = Exclude<ChannelMode, "chat">;
export type MakeKind = Extract<ComposerMode, "document" | "sheet" | "whiteboard">;

export const MAKE_KINDS: readonly MakeKind[] = ["document", "sheet", "whiteboard"];
export const isMakeKind = (mode: ChannelMode): mode is MakeKind => (MAKE_KINDS as readonly ChannelMode[]).includes(mode);

export const MODE_COPY: Record<ComposerMode, { name: LocaleKey; note: LocaleKey; placeholder: LocaleKey; command: `/${string}` }> = {
  goal: { name: "composer.goal.soloAria", note: "composer.mode.goalNote", placeholder: "composer.placeholder.goalMode", command: "/goal" },
  learn: { name: "composer.teachTask", note: "composer.mode.learnNote", placeholder: "composer.placeholder.learn", command: "/learn" },
  document: { name: "composer.document", note: "composer.mode.documentNote", placeholder: "composer.placeholder.document", command: "/document" },
  sheet: { name: "composer.sheet", note: "composer.mode.sheetNote", placeholder: "composer.placeholder.sheet", command: "/sheet" },
  whiteboard: { name: "composer.whiteboard", note: "composer.mode.whiteboardNote", placeholder: "composer.placeholder.whiteboard", command: "/whiteboard" },
};

/** The server knows two kinds of message. Every mode but the goal goes as a plain one that starts with its command. */
export const wireMode = (mode: ChannelMode): "chat" | "goal" => (mode === "goal" ? "goal" : "chat");

export function modeRequestText(mode: ChannelMode, text: string): string {
  if (mode === "chat" || mode === "goal") return text;
  // A command typed in full wins over the mode: "/sheet budget" makes a sheet with Document still on.
  const typed = /^\s*\/([a-z]+)(?:\s|$)/i.exec(text)?.[1]?.toLowerCase();
  if (typed && BUILT_IN_SLASH_COMMANDS.includes(typed)) return text;
  const { command } = MODE_COPY[mode];
  return text ? `${command} ${text}` : command;
}
