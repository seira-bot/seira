import type { ComposerMode } from "@/lib/composer-modes";
import { ui } from "@/lib/ui-anchor";

/** Each mode's row in the + menu, as the UI map knows it. */
export const MODE_UI = {
  document: ui("composer.document"),
  sheet: ui("composer.sheet"),
  whiteboard: ui("composer.whiteboard"),
  goal: ui("composer.goal"),
  learn: ui("composer.teach"),
} satisfies Record<ComposerMode, string>;
