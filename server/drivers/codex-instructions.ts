// Codex owns history; this receipt only remembers which bot rules and which
// volatile context parts the native thread last carried.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import { volatileClearedNote, volatileNote, type HeldVolatile, type VolatilePart } from "./prompt-split.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export interface CodexInstructionReceipt {
  instructions: string;
  /** A receipt from before part digests: one digest of the whole volatile half. */
  volatile?: string;
  /** What the native thread holds of the volatile half: each part's label and digest, by part id. */
  parts?: Record<string, { label: string; digest: string }>;
}

const isFingerprint = (value: string) => /^[0-9a-f]{64}$/.test(value);

function parseReceipt(raw: string | undefined): CodexInstructionReceipt | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (isFingerprint(trimmed)) return { instructions: trimmed };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as { instructions?: unknown; volatile?: unknown; parts?: unknown };
      if (typeof record.instructions === "string" && isFingerprint(record.instructions)) {
        return {
          instructions: record.instructions,
          ...(typeof record.volatile === "string" && isFingerprint(record.volatile) ? { volatile: record.volatile } : {}),
          ...(validParts(record.parts) ? { parts: record.parts } : {}),
        };
      }
    }
  } catch {}
  return null;
}

function validParts(value: unknown): value is Record<string, { label: string; digest: string }> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((part) =>
    Boolean(part) && typeof part === "object" && typeof (part as { label?: unknown }).label === "string"
    && typeof (part as { digest?: unknown }).digest === "string" && isFingerprint((part as { digest: string }).digest));
}

/** Preserve native configured rules when overriding Codex's developer slot. */
export function codexDeveloperInstructions(config: unknown, botInstructions: string): string {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("Codex returned no effective configuration; cannot safely update bot instructions.");
  }
  const configured = (config as Record<string, unknown>).developer_instructions;
  if (configured != null && typeof configured !== "string") {
    throw new Error("Codex returned invalid developer instructions; cannot safely update bot instructions.");
  }
  // Native rules go last, keeping their precedence over the bot's.
  return configured
    ? `${botInstructions || "No Seira bot-specific instructions remain."}\n\n${configured}`
    : botInstructions;
}

/** Brings the native thread's developer rules up to date, and works out the volatile note for this turn: only the parts
 * that changed since the thread last got them (all of them in a new thread, after a compaction, or from an older receipt).
 * `commitVolatile` records the parts as held once the provider accepted the turn; `forgetVolatile` drops them when Codex
 * compacts the thread, so the next turn sends every part again. */
export async function syncCodexInstructions(
  key: string,
  nativeThreadId: string,
  instructions: string,
  parts: readonly VolatilePart[],
  resumed: boolean,
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  mentionTurn = false,
): Promise<{ note: string; commitVolatile: (() => void) | null; forgetVolatile: () => void }> {
  const directory = join(DATA_DIR, "codex-instructions");
  const path = join(directory, `${digest(JSON.stringify([key, nativeThreadId]))}.sha256`);
  const fingerprint = digest(instructions);
  let previous: CodexInstructionReceipt | null;
  try {
    previous = parseReceipt(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    previous = null;
  }
  if (resumed && previous?.instructions !== fingerprint) {
    // Codex 0.153.4 keeps the old initial developer message until compaction, so an update is appended
    // only on change. inject_items flushes history before acknowledging; only then is the receipt written.
    try {
      await request("thread/inject_items", {
        threadId: nativeThreadId,
        items: [{
          type: "message",
          role: "developer",
          content: [{
            type: "input_text",
            text: "The following replaces the previous developer instruction block supplied by Seira, including its native configured rules and bot-specific instructions. Other Codex instructions and permissions still apply.\n\n"
              + (instructions || "No Seira bot-specific instructions remain."),
          }],
        }],
      });
    } catch (error) {
      if (error instanceof Error && /method not found|unknown method/i.test(error.message)) {
        throw new Error(`This Codex version cannot update bot instructions in a resumed session. Update Codex and retry: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }
  const held: HeldVolatile | null = resumed && previous?.parts ? new Map(Object.entries(previous.parts)) : null;
  const next = volatileNote(parts, held, mentionTurn ? ["mentions"] : []);
  // A receipt from before part digests that held context, now with none to send: the thread still has the old copy.
  const legacyHeld = resumed && !previous?.parts && typeof previous?.volatile === "string" && previous.volatile !== digest("");
  const note = next.note || (legacyHeld && !parts.length ? volatileClearedNote() : "");
  const write = (receipt: CodexInstructionReceipt) => {
    mkdirSync(directory, { recursive: true });
    writeFileAtomic(path, JSON.stringify(receipt), { mode: 0o600 });
  };
  const nextParts = Object.fromEntries(next.held);
  if (!resumed || previous?.instructions !== fingerprint) {
    // The parts stay pending until the provider accepts the turn, so a rejected one redelivers.
    write({ instructions: fingerprint });
  }
  let forgotten = false;
  const unchanged = previous?.instructions === fingerprint && held !== null && !note
    && JSON.stringify(previous.parts) === JSON.stringify(nextParts);
  const commitVolatile = unchanged ? null : () => {
    if (!forgotten) write({ instructions: fingerprint, parts: nextParts });
  };
  const forgetVolatile = () => {
    forgotten = true;
    write({ instructions: fingerprint });
  };
  return { note, commitVolatile, forgetVolatile };
}
