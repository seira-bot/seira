// The stable/volatile system-prompt split: the stable half stays byte-identical for a provider's
// cached prefix; a changed volatile half rides inside the turn that changed it.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { SendTurnInput } from "../contracts.ts";

export interface PromptHalves {
  stable: string | null;
  volatile: string;
}

export function promptHalves(
  turn: Pick<SendTurnInput, "system" | "systemStable" | "systemVolatile">,
): PromptHalves {
  const { systemStable, systemVolatile } = turn;
  if (typeof systemStable !== "string" || typeof systemVolatile !== "string") {
    return { stable: null, volatile: "" };
  }
  return { stable: systemStable, volatile: systemVolatile };
}

export const VOLATILE_CONTEXT_NOTE_PREFIX =
  "Context from Seira updated since this conversation started; it replaces any earlier copy:";

export const VOLATILE_CONTEXT_CLEARED_NOTE =
  "The Seira context notes from earlier in this conversation have been cleared; the standing instructions still apply.";

export function volatileContextNote(volatile: string, hadVolatile: boolean): string {
  const text = volatile.trim();
  if (text) return VOLATILE_CONTEXT_NOTE_PREFIX + "\n\n" + text;
  return hadVolatile ? VOLATILE_CONTEXT_CLEARED_NOTE : "";
}

export function withContextNote(note: string, text: string): string {
  if (!note) return text;
  return text ? note + "\n\n" + text : note;
}

export interface PromptSplitReceipt {
  stable: string;
  volatile: string;
  turnsSinceFull?: number;
  lastUsed?: number;
  peakUsed?: number;
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const EMPTY_FINGERPRINT = digest("");

export function promptSplitFingerprints(stable: string, volatile: string): PromptSplitReceipt {
  return { stable: digest(stable), volatile: digest(volatile) };
}

const receiptPath = (scope: string, key: string) =>
  join(DATA_DIR, "prompt-split", digest(JSON.stringify([scope, key])) + ".json");

export function readPromptSplitReceipt(scope: string, key: string): PromptSplitReceipt | null {
  try {
    const raw = JSON.parse(readFileSync(receiptPath(scope, key), "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as { stable?: unknown; volatile?: unknown; turnsSinceFull?: unknown; lastUsed?: unknown; peakUsed?: unknown };
      if (typeof record.stable === "string" && typeof record.volatile === "string") {
        return {
          stable: record.stable,
          volatile: record.volatile,
          ...(typeof record.turnsSinceFull === "number" ? { turnsSinceFull: record.turnsSinceFull } : {}),
          ...(typeof record.lastUsed === "number" && record.lastUsed > 0 ? { lastUsed: record.lastUsed } : {}),
          ...(typeof record.peakUsed === "number" && record.peakUsed > 0 ? { peakUsed: record.peakUsed } : {}),
        };
      }
    }
  } catch {}
  return null;
}

export function writePromptSplitReceipt(scope: string, key: string, receipt: PromptSplitReceipt): void {
  mkdirSync(join(DATA_DIR, "prompt-split"), { recursive: true });
  writeFileAtomic(receiptPath(scope, key), JSON.stringify(receipt), { mode: 0o600 });
}

export function deletePromptSplitReceipt(scope: string, key: string): void {
  try {
    rmSync(receiptPath(scope, key));
  } catch {}
}

/** reAnchorAfterTurns re-sends the full prompt after that many bare turns, for history rewrites no event reports. */
export function splitSessionPrompt(
  stable: string,
  volatile: string,
  previous: PromptSplitReceipt | null,
  fullSystem: string | undefined,
  text: string,
  perTurnVolatile = false,
  reAnchorAfterTurns = 0,
): { text: string; receipt: PromptSplitReceipt } {
  const fingerprints = promptSplitFingerprints(stable, volatile);
  const turnsSinceFull = typeof previous?.turnsSinceFull === "number" ? previous.turnsSinceFull : 0;
  const reAnchor = reAnchorAfterTurns > 0 && previous !== null && turnsSinceFull >= reAnchorAfterTurns;
  if (previous === null || previous.stable !== fingerprints.stable || reAnchor) {
    return { text: fullSystem ? fullSystem + "\n\n" + text : text, receipt: { ...fingerprints, turnsSinceFull: 0 } };
  }
  const note = previous.volatile === fingerprints.volatile && !perTurnVolatile
    ? ""
    : volatileContextNote(volatile, previous.volatile !== EMPTY_FINGERPRINT);
  return { text: withContextNote(note, text), receipt: { ...fingerprints, turnsSinceFull: turnsSinceFull + 1 } };
}

/** The stable half a per-thread process is keyed on: without the team roster (`systemRoster`), which a warm process takes
 * as a note (withRosterNote) when it changes, so adding, renaming or removing a bot relaunches no engine. */
export function keyedStable(turn: Pick<SendTurnInput, "systemStable" | "systemRoster">): string | undefined {
  const { systemStable: stable, systemRoster: roster } = turn;
  return stable !== undefined && roster ? stable.replace(roster, "") : stable;
}

/** The team roster as it is now, before `text`, when it differs from what the process last had (`had`). */
export function withRosterNote(text: string, roster: string, had: string): string {
  if (roster === had) return text;
  const note = `<system-reminder>\n${roster.trim() ? `The team roster changed since this session started. It replaces the roster in your instructions:\n\n${roster.trim()}` : "The team roster in your instructions is out of date: it has no members now."}\n</system-reminder>`;
  return text ? `${note}\n\n${text}` : note;
}

/** One labelled section of the volatile half (SendTurnInput.systemVolatileParts). */
export interface VolatilePart {
  id: string;
  label: string;
  text: string;
}

/** What a session has been given of the volatile half: each part's label and digest, by part id. */
export type HeldVolatile = ReadonlyMap<string, { label: string; digest: string }>;

const VOLATILE_LAUNCH_LEAD = "This part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt. It replaces any earlier copy:";
const VOLATILE_CHANGED_LEAD = "This part of your instructions changed since this session started. It replaces the earlier copy:";
const VOLATILE_CLEARED = "The notes that were in your instructions when this session started have been cleared.";
const VOLATILE_PARTS_LAUNCH_LEAD =
  "This part of your instructions changes from turn to turn, so it arrives here instead of in the system prompt. It replaces any earlier copy." +
  " It comes in named parts: a later note may repeat only the parts that changed, and a part it does not repeat still holds.";
const VOLATILE_PARTS_CHANGED_LEAD =
  "These parts of your instructions changed since you last got them. Each replaces the earlier part of the same name; every other part still holds.";

/** The turn's volatile half as parts: its labelled sections, or the whole string as one unnamed part from a caller that
 * does not label them. Empty parts are left out. */
export function volatilePartsOf(turn: Pick<SendTurnInput, "systemVolatile" | "systemVolatileParts">): VolatilePart[] {
  if (turn.systemVolatileParts) return turn.systemVolatileParts.filter((part) => part.text.trim()).map(({ id, label, text }) => ({ id, label, text }));
  const whole = turn.systemVolatile ?? "";
  return whole.trim() ? [{ id: "", label: "", text: whole }] : [];
}

function heldOf(parts: readonly VolatilePart[]): Map<string, { label: string; digest: string }> {
  return new Map(parts.map((part) => [part.id, { label: part.label, digest: digest(`${part.label}\0${part.text.trim()}`) }]));
}

const named = (label: string) => `[${label || "Context"}]`;
/** A part's own text under its name, kept as written but for the blank lines that separated it in the system prompt. */
const partText = (text: string) => text.replace(/^\n+/, "").trimEnd();
const reminder = (body: string) => `<system-reminder>\n${body}\n</system-reminder>`;

/** The volatile note for a session that holds `held` (null: nothing it can be trusted to still hold, as in a new session or
 * after a compaction), and what it holds once the note is sent. Only parts that changed, or are listed in `always`, ride
 * the note, and a part that is gone is named as gone; with nothing to say the note is empty. An unnamed part (a caller that
 * does not label its sections) keeps the one-piece wording. */
export function volatileNote(
  parts: readonly VolatilePart[],
  held: HeldVolatile | null,
  always: readonly string[] = [],
): { note: string; held: Map<string, { label: string; digest: string }> } {
  const next = heldOf(parts);
  const unnamed = parts.every((part) => !part.label) && [...(held?.values() ?? [])].every((part) => !part.label);
  if (held === null) {
    if (!parts.length) return { note: "", held: next };
    const body = unnamed
      ? `${VOLATILE_LAUNCH_LEAD}\n\n${parts.map((part) => part.text.trim()).join("\n\n")}`
      : `${VOLATILE_PARTS_LAUNCH_LEAD}\n\n${parts.map((part) => `${named(part.label)}\n${partText(part.text)}`).join("\n\n")}`;
    return { note: reminder(body), held: next };
  }
  const changed = parts.filter((part) => held.get(part.id)?.digest !== next.get(part.id)!.digest || always.includes(part.id) || (!part.id && always.length > 0));
  const gone = [...held].filter(([id]) => !next.has(id)).map(([, part]) => part.label);
  if (!changed.length && !gone.length) return { note: "", held: next };
  if (!parts.length) return { note: reminder(VOLATILE_CLEARED), held: next };
  const body = unnamed
    ? `${VOLATILE_CHANGED_LEAD}\n\n${parts.map((part) => part.text.trim()).join("\n\n")}`
    : [VOLATILE_PARTS_CHANGED_LEAD, ...changed.map((part) => `${named(part.label)}\n${partText(part.text)}`), ...gone.map((label) => `${named(label)} No longer applies.`)].join("\n\n");
  return { note: reminder(body), held: next };
}

/** The note for a session that held volatile parts and now has none. */
export const volatileClearedNote = () => reminder(VOLATILE_CLEARED);

/** The volatile half as a reminder in a Claude turn, by the CLI's own out-of-band convention: on a
 * live session when it changed, and in a new process's first message (`launch`), so the launched
 * system prompt is the stable half alone and a relaunch keeps a prefix the provider already cached.
 * The whole half in one piece; a Claude session itself sends only the parts that changed (volatileNote). */
export function withVolatileNote(text: string, volatile: string, launch = false): string {
  const parts = volatile.trim() ? [{ id: "", label: "", text: volatile }] : [];
  const note = launch && parts.length
    ? volatileNote(parts, null).note
    : parts.length
      ? volatileNote(parts, new Map()).note
      : reminder(VOLATILE_CLEARED);
  return withContextNote(note, text);
}

/** Per thread, the volatile parts a closed Claude process's session held as of its last answered turn, so a relaunch that
 * resumes that same session sends only what changed since. In memory only: after a restart a relaunch sends them all once. */
export function volatileAcrossRelaunches() {
  const kept = new Map<string, { sessionId: string; held: HeldVolatile }>();
  const unsplit = new Set<string>();
  return {
    closed(threadId: string, sessionId: string | null, held: HeldVolatile | null): void {
      if (sessionId && held && !unsplit.has(threadId)) kept.set(threadId, { sessionId, held });
      else kept.delete(threadId);
    },
    /** The first message's note for a new process; with `split` false the volatile half is in its system prompt, not in the
     * session's history, so nothing of it is kept for a later relaunch. */
    launch(threadId: string, turn: Pick<SendTurnInput, "systemVolatile" | "systemVolatileParts" | "mentionTurn">, resumed: string | null, split: boolean) {
      const before = kept.get(threadId);
      kept.delete(threadId);
      const parts = volatilePartsOf(turn);
      if (!split) {
        unsplit.add(threadId);
        return { note: "", held: volatileNote(parts, null).held };
      }
      unsplit.delete(threadId);
      return volatileNote(parts, resumed && before?.sessionId === resumed ? before.held : null, turn.mentionTurn ? ["mentions"] : []);
    },
  };
}
