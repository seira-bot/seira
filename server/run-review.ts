// The owner's "Review wasteful runs" switch and who writes the reviews, kept in <data>/run-review.json.
import { readFileSync } from "node:fs";
import type { RunReviewSettings } from "../shared/usage-flags.ts";
import { writeFileAtomic } from "./atomic.ts";

const OFF: RunReviewSettings = { on: false, writer: null, causes: false };

function parse(text: string): RunReviewSettings {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return OFF;
  const { on, writer, causes } = value as Record<string, unknown>;
  return { on: on === true, writer: typeof writer === "string" && writer ? writer : null, causes: causes === true };
}

export function createRunReview({ file }: { file: string }) {
  let saved: RunReviewSettings | null = null;
  const view = (): RunReviewSettings => {
    if (saved) return saved;
    try { saved = parse(readFileSync(file, "utf8")); } catch { saved = OFF; }
    return saved;
  };
  /** Null when the change could not be saved. */
  const set = (patch: Partial<RunReviewSettings>): RunReviewSettings | null => {
    const next = { ...view(), ...patch };
    try { writeFileAtomic(file, JSON.stringify(next), { mode: 0o600 }); } catch { return null; }
    saved = next;
    return next;
  };
  return { view, set };
}

export type RunReview = ReturnType<typeof createRunReview>;
