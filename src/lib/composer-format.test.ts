import { describe, expect, it } from "vitest";
import { applyComposerFormat, COMPOSER_FORMATS, composerFormatFor, composerFormatKeys, type ComposerFormat } from "./composer-format";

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

/** `«` and `»` mark the selection, `|` a caret. */
function read(marked: string) {
  const caret = marked.indexOf("|");
  if (caret >= 0) return { text: marked.slice(0, caret) + marked.slice(caret + 1), start: caret, end: caret };
  const start = marked.indexOf("«");
  return { text: marked.replace(/[«»]/g, ""), start, end: marked.indexOf("»") - 1 };
}
function show({ text, start, end }: { text: string; start: number; end: number }) {
  return start === end ? `${text.slice(0, start)}|${text.slice(start)}` : `${text.slice(0, start)}«${text.slice(start, end)}»${text.slice(end)}`;
}
function press(marked: string, format: ComposerFormat) {
  const { text, start, end } = read(marked);
  return show(applyComposerFormat(text, start, end, format));
}

describe("each format, with a second press that removes it", () => {
  it.each<[ComposerFormat, string, string]>([
    ["bold", "a «big» dog", "a **«big»** dog"],
    ["bold", "hi |", "hi **|**"],
    ["italic", "a «big» dog", "a _«big»_ dog"],
    ["italic", "|", "_|_"],
    ["code", "run «ls» now", "run `«ls»` now"],
    ["code", "|", "`|`"],
    ["codeBlock", "«ls\ncd»", "```\n«ls\ncd»\n```"],
    ["codeBlock", "one\n«  two»\nthree", "one\n```\n«  two»\n```\nthree"],
    ["codeBlock", "|", "```\n|\n```"],
    ["quote", "«one\n\ntwo»\nthree", "> «one\n> \n> two»\nthree"],
    ["quote", "one\nt|wo", "one\n> t|wo"],
    ["quote", "|", "> |"],
    ["list", "«one\ntwo»\nthree", "- «one\n- two»\nthree"],
    ["list", "one\nt|wo", "one\n- t|wo"],
    ["list", "|", "- |"],
    ["list", "> o|ne", "> - o|ne"],
    ["link", "|", "[|]()"],
  ])("%s: %s", (format, before, after) => {
    expect(press(before, format)).toBe(after);
    expect(press(after, format)).toBe(before);
  });
});

it("a second press at the end of what was typed between the marks goes on after them", () => {
  expect(press("a **word|**", "bold")).toBe("a **word**|");
  expect(press("_word|_ b", "italic")).toBe("_word_| b");
  expect(press("`a` `ls|`", "code")).toBe("`a` `ls`|");
  expect(press("x |**word**", "bold")).toBe("x **|****word**");
  expect(press("snake|_case", "italic")).toBe("snake_|__case");
  expect(press("snake_case _word|_", "italic")).toBe("snake_case _word_|");
  expect(press("_snake_case|_", "italic")).toBe("_snake_case_|");
  expect(press("a_b|_c", "italic")).toBe("a_b_|__c");
  expect(press("**open\nword|**", "bold")).toBe("**open\nword**|****");
});

describe("code block", () => {
  it("goes on lines of its own when the selection is inside a line", () => {
    expect(press("run «ls» now", "codeBlock")).toBe("run \n```\n«ls»\n```\n now");
    expect(press("run |now", "codeBlock")).toBe("run \n```\n|\n```\nnow");
  });

  it("uses a longer fence around text that has one", () => {
    expect(press("«```\nls\n``` x»", "codeBlock")).toBe("````\n«```\nls\n``` x»\n````");
  });

  it("removes the block from a caret, a part of the code, or the fences in the selection", () => {
    expect(press("a\n```js\none\nt|wo\n```\nb", "codeBlock")).toBe("a\none\nt|wo\nb");
    expect(press("«```\none\n```»", "codeBlock")).toBe("«one»");
  });

  it("starts a second block on the line after a closed one", () => {
    expect(press("```\nls\n```\n|", "codeBlock")).toBe("```\nls\n```\n```\n|\n```");
    expect(press("```\nls\n```\n|cd", "codeBlock")).toBe("```\nls\n```\n```\n|\n```\ncd");
    expect(press("```\nls\n```|", "codeBlock")).toBe("ls|");
  });

  it("leaves an unclosed fence alone", () => {
    expect(press("```\n«one»", "codeBlock")).toBe("```\n```\n«one»\n```");
  });
});

describe("quote and list", () => {
  it("leave the line after the selection alone when the selection ends with a new line", () => {
    expect(applyComposerFormat("one\ntwo", 0, 4, "list").text).toBe("- one\ntwo");
  });

  it("list marks only the lines without a mark, skips empty lines and keeps the indent", () => {
    expect(press("«- one\n\n  two»", "list")).toBe("«- one\n\n  - two»");
  });

  it("removes marks that the selection starts inside of", () => {
    expect(press("«> one\n> two»", "quote")).toBe("«one\ntwo»");
    expect(press("«* one»", "list")).toBe("«one»");
  });
});

describe("link", () => {
  it("puts the caret where the address goes, and a second press gives the text back", () => {
    expect(press("see «the docs» now", "link")).toBe("see [the docs](|) now");
    expect(press("see [the docs](|) now", "link")).toBe("see «the docs» now");
  });

  it("takes a selected address as the address and puts the caret in the text", () => {
    expect(press("«https://example.com/a_(b)»", "link")).toBe("[|](https://example.com/a_(b))");
    expect(press("[|](https://example.com/a_(b))", "link")).toBe("«https://example.com/a_(b)»");
  });

  it("removes a link that is selected whole, and starts a new one right after a link", () => {
    expect(press("«[docs](https://example.com)»", "link")).toBe("«docs»");
    expect(press("[docs](https://example.com)|", "link")).toBe("[docs](https://example.com)[|]()");
  });
});

describe("composerFormatKeys", () => {
  it("names a shortcut only for the formats that have one", () => {
    expect(COMPOSER_FORMATS.filter((format) => composerFormatKeys(format, false))).toEqual(["bold", "italic", "code"]);
    expect(composerFormatKeys("bold", true)).toEqual({ label: "⌘+B", aria: "Meta+B" });
    expect(composerFormatKeys("code", false)).toEqual({ label: "Ctrl+E", aria: "Control+E" });
  });
});
