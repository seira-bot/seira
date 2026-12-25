import { describe, expect, it } from "vitest";

import type { Bot, Message } from "@/state/store";
import { CONTEXT_WARNING_PERCENT, compactedSinceReading, roomContextWarnings } from "./context-warning";

const line = (role: Message["role"], kind: Message["kind"]) => ({ role, kind });
const bot = (id: string) => ({ id, name: id }) as Bot;

describe("context warning", () => {
  it("counts a reading as old from the summary until the bot's next reply", () => {
    expect(CONTEXT_WARNING_PERCENT).toBe(80);
    const history = [line("user", "text"), line("bot", "text")];
    expect(compactedSinceReading(history)).toBe(false);
    const compacted = [...history, line("bot", "compaction")];
    expect(compactedSinceReading(compacted)).toBe(true);
    expect(compactedSinceReading([...compacted, line("user", "text"), line("bot", "activity"), line("bot", "text")])).toBe(false);
  });

  it("lists room members at 80% or more in roster order, with a pending Compact now", () => {
    const members = [bot("Scout"), bot("Pixel"), bot("Quill")];
    const warnings = roomContextWarnings({ memberContext: {
      Quill: { tokens: 190_000, window: 200_000, compactRequested: true },
      Scout: { tokens: 170_000, window: 200_000 },
      Pixel: { tokens: 100_000, window: 200_000 },
    } }, members);
    expect(warnings.map(({ bot: member, tokens, requested }) => [member.id, tokens, requested]))
      .toEqual([["Scout", 170_000, false], ["Quill", 190_000, true]]);
    expect(roomContextWarnings({ memberContext: null }, members)).toEqual([]);
  });
});
