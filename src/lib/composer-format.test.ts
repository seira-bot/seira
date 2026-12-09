import { describe, expect, it } from "vitest";
import { applyComposerFormat, composerFormatFor } from "./composer-format";

const key = (key: string, extra: Partial<Parameters<typeof composerFormatFor>[0]> = {}) =>
  ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...extra });

describe("composerFormatFor", () => {
  it("reads Ctrl on Windows and Linux, Command on a Mac", () => {
    expect(composerFormatFor(key("b", { ctrlKey: true }), false)).toBe("bold");
    expect(composerFormatFor(key("и", { ctrlKey: true, code: "KeyB" }), false)).toBe("bold");
    expect(composerFormatFor(key("ш", { metaKey: true, code: "KeyI" }), true)).toBe("italic");
    expect(composerFormatFor(key("у", { ctrlKey: true, code: "KeyE" }), false)).toBe("code");
    expect(composerFormatFor(key("и", { code: "KeyB" }), false)).toBeNull();
    expect(composerFormatFor(key("I", { ctrlKey: true }), false)).toBe("italic");
    expect(composerFormatFor(key("e", { ctrlKey: true }), false)).toBe("code");
    expect(composerFormatFor(key("b", { metaKey: true }), true)).toBe("bold");
  });

  it("ignores the other platform key, extra modifiers and other letters", () => {
    expect(composerFormatFor(key("b", { metaKey: true }), false)).toBeNull();
    expect(composerFormatFor(key("b", { ctrlKey: true }), true)).toBeNull();
    expect(composerFormatFor(key("b", { ctrlKey: true, shiftKey: true }), false)).toBeNull();
    expect(composerFormatFor(key("b", { ctrlKey: true, altKey: true }), false)).toBeNull();
    expect(composerFormatFor(key("k", { ctrlKey: true }), false)).toBeNull();
    expect(composerFormatFor(key("b"), false)).toBeNull();
  });
});

describe("applyComposerFormat", () => {
  it("wraps the selection and keeps it selected", () => {
    const edit = applyComposerFormat("make this loud", 5, 9, "bold");
    expect(edit).toEqual({ text: "make **this** loud", start: 7, end: 11 });
    expect(edit.text.slice(edit.start, edit.end)).toBe("this");
  });

  it("uses an underscore for italic and a backtick for code", () => {
    expect(applyComposerFormat("a word", 2, 6, "italic").text).toBe("a _word_");
    expect(applyComposerFormat("run ls now", 4, 6, "code").text).toBe("run `ls` now");
  });

  it("puts the caret between a new pair of marks when nothing is selected", () => {
    expect(applyComposerFormat("hi ", 3, 3, "bold")).toEqual({ text: "hi ****", start: 5, end: 5 });
  });

  it("keeps spaces at the edge of the selection outside the marks", () => {
    expect(applyComposerFormat("a big dog", 1, 6, "bold").text).toBe("a **big** dog");
  });

  it("treats a selection of only spaces like no selection", () => {
    expect(applyComposerFormat("a  b", 1, 3, "italic")).toEqual({ text: "a  __b", start: 4, end: 4 });
  });

  it("removes the marks around the selection", () => {
    expect(applyComposerFormat("a **big** dog", 4, 7, "bold")).toEqual({ text: "a big dog", start: 2, end: 5 });
  });

  it("removes the marks inside the selection", () => {
    expect(applyComposerFormat("a **big** dog", 2, 9, "bold")).toEqual({ text: "a big dog", start: 2, end: 5 });
  });

  it("does not take bold marks for italic", () => {
    expect(applyComposerFormat("a **big** dog", 4, 7, "italic").text).toBe("a **_big_** dog");
  });

  it("accepts a backwards selection", () => {
    expect(applyComposerFormat("a dog", 5, 2, "code").text).toBe("a `dog`");
  });
});
