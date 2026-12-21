import { describe, expect, it } from "vitest";

import { ghostChoices, ghostKeyResult } from "./ghost-suggestion";

const key = (k: string, over: Partial<KeyboardEvent> = {}) => ({ key: k, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...over });
const reply = (prompt: string) => ({ title: prompt, prompt });

describe("composer suggestion", () => {
  it("offers the chips of the bot's finished last reply only", () => {
    const lines = [{ role: "user" as const, kind: "text" }, { role: "bot" as const, kind: "text", suggestedReplies: [reply("Yes, go"), reply("Not now")] }, { role: "bot" as const, kind: "tool" }];
    expect(ghostChoices(lines, false)).toEqual(["Yes, go", "Not now"]);
    expect(ghostChoices(lines, true)).toEqual([]);
    expect(ghostChoices([...lines, { role: "user", kind: "text" }], false)).toEqual([]);
    expect(ghostChoices(undefined, false)).toEqual([]);
  });

  it("Tab or → fills an empty field, Tab again switches choice, nothing else is taken", () => {
    const choices = ["Yes, go", "Not now"];
    expect(ghostKeyResult(key("Tab"), "", choices)).toBe("Yes, go");
    expect(ghostKeyResult(key("ArrowRight"), "", choices)).toBe("Yes, go");
    expect(ghostKeyResult(key("Tab"), "Yes, go", choices)).toBe("Not now");
    expect(ghostKeyResult(key("Tab"), "Not now", choices)).toBe("Yes, go");
    expect(ghostKeyResult(key("ArrowRight"), "Yes, go", choices)).toBeNull();
    expect(ghostKeyResult(key("Tab"), "Yes, go but later", choices)).toBeNull();
    expect(ghostKeyResult(key("Tab", { shiftKey: true }), "", choices)).toBeNull();
    expect(ghostKeyResult(key("Enter"), "", choices)).toBeNull();
    expect(ghostKeyResult(key("Tab"), "", [])).toBeNull();
    expect(ghostKeyResult(key("Tab"), "Yes, go", ["Yes, go"])).toBeNull();
  });
});
