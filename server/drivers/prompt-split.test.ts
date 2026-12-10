import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  deletePromptSplitReceipt,
  promptHalves,
  promptSplitFingerprints,
  readPromptSplitReceipt,
  splitSessionPrompt,
  volatileAcrossRelaunches,
  volatileContextNote,
  volatileNote,
  volatilePartsOf,
  withContextNote,
  withVolatileNote,
  writePromptSplitReceipt,
} from "./prompt-split.ts";
import type { PromptSplitReceipt } from "./prompt-split.ts";

describe("promptHalves", () => {
  it("reads the split only when a turn carries both halves", () => {
    expect(promptHalves({ system: "all", systemStable: "keep", systemVolatile: "swap" })).toEqual({
      stable: "keep",
      volatile: "swap",
    });
    expect(promptHalves({ system: "all" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemStable: "keep" })).toEqual({ stable: null, volatile: "" });
    expect(promptHalves({ system: "all", systemVolatile: "swap" })).toEqual({ stable: null, volatile: "" });
  });
});

describe("volatileContextNote", () => {
  it("labels the current copy, announces a clearing, and stays quiet for never-set halves", () => {
    expect(volatileContextNote("Memory: likes quiet hours.", false))
      .toBe("Context from Seira updated since this conversation started; it replaces any earlier copy:\n\nMemory: likes quiet hours.");
    expect(volatileContextNote("  ", true)).toContain("have been cleared");
    expect(volatileContextNote("", false)).toBe("");
  });
});

describe("withContextNote", () => {
  it("prepends the note, keeps bare text bare, and passes through empty notes", () => {
    expect(withContextNote("note", "text")).toBe("note\n\ntext");
    expect(withContextNote("note", "")).toBe("note");
    expect(withContextNote("", "text")).toBe("text");
  });
});

describe("prompt-split receipts", () => {
  it("round-trips the halves a native session last carried", () => {
    const scope = "test-driver";
    const key = randomUUID();
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    const receipt = promptSplitFingerprints("stable rules", "memory");
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    expect(readPromptSplitReceipt(scope, randomUUID())).toBeNull();
  });

  it("round-trips the re-anchor turn counter and drops receipts on demand", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), turnsSinceFull: 4 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    deletePromptSplitReceipt(scope, key);
    expect(readPromptSplitReceipt(scope, key)).toBeNull();
    deletePromptSplitReceipt(scope, key);
    deletePromptSplitReceipt(scope, randomUUID());
  });

  it("round-trips the last reported context size and drops invalid values", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 167218 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    for (const invalid of [0, -4096, "167218", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, lastUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.lastUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });

  it("retains the context high-water mark separately from the final report", () => {
    const scope = "test-driver";
    const key = randomUUID();
    const receipt = { ...promptSplitFingerprints("stable rules", "memory"), lastUsed: 75000, peakUsed: 100000 };
    writePromptSplitReceipt(scope, key, receipt);
    expect(readPromptSplitReceipt(scope, key)).toEqual(receipt);
    for (const invalid of [0, -4096, "100000", null, undefined]) {
      writePromptSplitReceipt(scope, key, { ...receipt, peakUsed: invalid } as unknown as PromptSplitReceipt);
      expect(readPromptSplitReceipt(scope, key)?.peakUsed).toBeUndefined();
    }
    deletePromptSplitReceipt(scope, key);
  });
});

describe("splitSessionPrompt", () => {
  const fullSystem = "stable rules.\n\nmemory";

  it("delivers the full prompt to an untracked session, then sends later turns bare", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    expect(first.text).toBe(fullSystem + "\n\nfirst");
    const second = splitSessionPrompt("stable rules.", "memory", first.receipt, fullSystem, "second");
    expect(second.text).toBe("second");
  });

  it("rides a changed volatile half as a labelled note", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("stable rules.", "moved to Toronto", first.receipt, fullSystem, "second");
    expect(second.text).toBe(
      "Context from Seira updated since this conversation started; it replaces any earlier copy:\n\nmoved to Toronto\n\nsecond",
    );
  });

  it("announces a cleared volatile half once", () => {
    const first = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    const cleared = splitSessionPrompt("stable rules.", "", first.receipt, fullSystem, "cleared");
    expect(cleared.text).toContain("have been cleared");
    const still = splitSessionPrompt("stable rules.", "", cleared.receipt, fullSystem, "still");
    expect(still.text).toBe("still");
  });

  it("redelivers an unchanged volatile half on a turn that carries its own mention context", () => {
    const first = splitSessionPrompt("stable rules.", "Tagged: @Testy", null, fullSystem, "first");
    const untagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "untagged");
    expect(untagged.text).toBe("untagged");
    const tagged = splitSessionPrompt("stable rules.", "Tagged: @Testy", first.receipt, fullSystem, "tagged", true);
    expect(tagged.text).toContain("replaces any earlier copy");
    expect(tagged.text).toContain("Tagged: @Testy");
    expect(tagged.text.endsWith("tagged")).toBe(true);
  });

  it("re-delivers the full prompt when the stable half changes", () => {
    const first = splitSessionPrompt("old rules.", "memory", null, fullSystem, "first");
    const second = splitSessionPrompt("new rules.", "memory", first.receipt, "new rules.\n\nmemory", "second");
    expect(second.text).toBe("new rules.\n\nmemory\n\nsecond");
  });

  it("re-anchors the full prompt after the requested run of bare turns", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfirst");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 3);
    expect(state.text).toBe("second");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "third", false, 3);
    expect(state.text).toBe("third");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fourth", false, 3);
    expect(state.text).toBe("fourth");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "fifth", false, 3);
    expect(state.text).toBe(fullSystem + "\n\nfifth");
    expect(state.receipt.turnsSinceFull).toBe(0);
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "sixth", false, 3);
    expect(state.text).toBe("sixth");
  });

  it("never re-anchors unless the caller opts in", () => {
    let state = splitSessionPrompt("stable rules.", "memory", null, fullSystem, "first");
    for (let turn = 2; turn <= 20; turn++) {
      state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "turn " + turn);
      expect(state.text).toBe("turn " + turn);
    }
  });

  it("counts a legacy receipt without a turn counter from zero", () => {
    const legacy = promptSplitFingerprints("stable rules.", "memory");
    let state = splitSessionPrompt("stable rules.", "memory", legacy, fullSystem, "first", false, 1);
    expect(state.text).toBe("first");
    state = splitSessionPrompt("stable rules.", "memory", state.receipt, fullSystem, "second", false, 1);
    expect(state.text).toBe(fullSystem + "\n\nsecond");
  });
});

describe("volatileNote", () => {
  const memory = { id: "memory", label: "Memory", text: "\n\nYour memory:\nlikes tea" };
  const recent = (what: string) => ({ id: "recent", label: "Recent work", text: `\n\nRecent: ${what}` });
  const mentions = { id: "mentions", label: "Mentions", text: "The user named Kiwi." };

  it("names every part in the first copy", () => {
    const { note, held } = volatileNote([memory, recent("sink")], null);
    expect(note).toMatch(/^<system-reminder>\nThis part of your instructions changes from turn to turn/);
    expect(note).toContain("[Memory]\nYour memory:\nlikes tea\n\n[Recent work]\nRecent: sink");
    expect([...held.keys()]).toEqual(["memory", "recent"]);
  });

  it("repeats only the parts that changed, and names the ones that are gone", () => {
    const first = volatileNote([memory, recent("sink"), mentions], null).held;
    const changed = volatileNote([memory, recent("roof"), mentions], first);
    expect(changed.note).toContain("[Recent work]\nRecent: roof");
    expect(changed.note).not.toContain("likes tea");
    expect(changed.note).not.toContain("Kiwi");
    const gone = volatileNote([memory, recent("roof")], changed.held);
    expect(gone.note).toContain("[Mentions] No longer applies.");
    expect(gone.note).not.toContain("Recent: roof");
  });

  it("says nothing when nothing changed", () => {
    const held = volatileNote([memory, recent("sink")], null).held;
    expect(volatileNote([memory, recent("sink")], held).note).toBe("");
    expect(volatileNote([], new Map()).note).toBe("");
  });

  it("repeats a part named in always even when it is unchanged", () => {
    const held = volatileNote([memory, mentions], null).held;
    const again = volatileNote([memory, mentions], held, ["mentions"]);
    expect(again.note).toContain("[Mentions]\nThe user named Kiwi.");
    expect(again.note).not.toContain("likes tea");
  });

  it("says the notes were cleared when no part is left", () => {
    const held = volatileNote([memory], null).held;
    expect(volatileNote([], held).note).toContain("have been cleared");
  });

  it("keeps the one-piece wording for an unnamed volatile half", () => {
    const parts = volatilePartsOf({ systemVolatile: "Your memory:\nlikes tea" });
    expect(parts).toEqual([{ id: "", label: "", text: "Your memory:\nlikes tea" }]);
    const first = volatileNote(parts, null);
    expect(first.note).toBe(withVolatileNote("", "Your memory:\nlikes tea", true));
    expect(volatileNote(parts, first.held).note).toBe("");
    expect(volatileNote(parts, first.held, ["mentions"]).note).toBe(withVolatileNote("", "Your memory:\nlikes tea"));
  });

  it("takes labelled parts over the joined string and drops empty ones", () => {
    expect(volatilePartsOf({ systemVolatile: "x", systemVolatileParts: [memory, { id: "files", label: "File locations", text: "  " }] }))
      .toEqual([memory]);
  });
});

describe("volatileAcrossRelaunches", () => {
  const memory = { id: "memory", label: "Memory", text: "\n\nYour memory:\nlikes tea" };
  const turn = { systemVolatile: memory.text, systemVolatileParts: [memory] };

  it("lets a relaunch that resumes the same session skip what it already holds", () => {
    const across = volatileAcrossRelaunches();
    const first = across.launch("t", turn, null, true);
    across.closed("t", "s1", first.held);
    expect(across.launch("t", turn, "s1", true).note).toBe("");
  });

  it("sends everything to another session or after nothing was kept", () => {
    const across = volatileAcrossRelaunches();
    across.closed("t", "s1", across.launch("t", turn, null, true).held);
    expect(across.launch("t", turn, "s2", true).note).toContain("[Memory]");
    expect(across.launch("t", turn, "s1", true).note).toContain("[Memory]");
  });

  it("keeps nothing from a process whose system prompt held the volatile half", () => {
    const across = volatileAcrossRelaunches();
    const unsplit = across.launch("t", turn, null, false);
    expect(unsplit.note).toBe("");
    across.closed("t", "s1", unsplit.held);
    expect(across.launch("t", turn, "s1", true).note).toContain("[Memory]");
  });
});
