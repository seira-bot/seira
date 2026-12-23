import type { DeskStripFeed } from "../shared/desk-strip";

export const DESK_STRIP_LIMITS: Readonly<{ bots: number; name: number; id: number; label: number }>;
/** Null when the feed breaks a limit or a type; otherwise only its known fields. */
export function validStripFeed(value: unknown): DeskStripFeed | null;
