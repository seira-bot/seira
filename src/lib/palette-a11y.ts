import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";

const KEY_WORDS: Record<string, "control" | "command" | "shift" | "option" | "enter"> = {
  ctrl: "control",
  control: "control",
  "⌘": "command",
  cmd: "command",
  meta: "command",
  "⇧": "shift",
  shift: "shift",
  "⌥": "option",
  option: "option",
  alt: "option",
  "↵": "enter",
  enter: "enter",
  return: "enter",
};

const WORD_KEYS = {
  control: "palette.key.control",
  command: "palette.key.command",
  shift: "palette.key.shift",
  option: "palette.key.option",
  alt: "palette.key.alt",
  enter: "palette.key.enter",
} as const satisfies Record<string, LocaleKey>;

/** Spoken word of one key token. A token without a word, such as a letter, stays as it is. */
export function paletteKeyWord(token: string, mac: boolean = isMacPlatform()): string {
  const word = KEY_WORDS[token.trim().toLowerCase()];
  if (!word) return token;
  return t(WORD_KEYS[word === "option" && !mac ? "alt" : word]);
}

export interface PaletteRowLabelInput {
  label: string;
  section: string;
  keys?: readonly string[];
  mac?: boolean;
}

/** The accessible name of a row: its label, its section, then its keys, for example "New bot, Go to, Control N". */
export function paletteRowLabel({ label, section, keys, mac = isMacPlatform() }: PaletteRowLabelInput): string {
  const parts = [label, section];
  if (keys && keys.length > 0) parts.push(keys.map((key) => paletteKeyWord(key, mac)).join(" "));
  return parts.join(", ");
}

/** An element id for a row. A character that an id may not hold becomes `_` and its code in hex. */
export function paletteOptionId(rowId: string): string {
  return `palette-option-${rowId.replace(/[^A-Za-z0-9-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}_`)}`;
}
