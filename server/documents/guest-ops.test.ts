import { describe, expect, it } from "vitest";

import { DOCUMENT_LIMITS as L, type DocumentBlock, type DocumentBlockContent } from "../../shared/document.ts";
import { applyGuestOps } from "./guest-ops.ts";

const ADA = { kind: "person", id: "ada" } as const;
const doc = (...blocks: DocumentBlockContent[]): DocumentBlock[] => blocks.map((block, index) => ({ ...block, id: `b${index + 1}`, seq: 1, by: ADA }));
const PLAIN = doc({ type: "paragraph", text: "one" }, { type: "code", text: "![x](https://x.test/x.png)" }, { type: "image", attachment: "a.png", text: "Caption" });

let made = 0;
const apply = (ops: unknown, current = PLAIN, base = 1) => applyGuestOps(current, ops, { guest: "g1", seq: 2, base, newId: () => `bn${(made++).toString(36)}` });
const codes = (ops: unknown, current = PLAIN, base = 1) => {
  const outcome = apply(ops, current, base);
  return outcome.ok ? "ok" : [...new Set(outcome.refused.map((one) => one.code))].join();
};
const insert = (block: object) => ({ op: "insert", block });
const says = (text: string) => codes([insert({ type: "paragraph", text })]);

describe("a guest's ops", () => {
  it("change text blocks, and the blocks they change name the guest", () => {
    const outcome = apply([insert({ type: "heading", text: "Hi **there**", level: 2 }), { op: "update", id: "b1", set: { text: "two" } }, { op: "move", id: "b1", after: "b2" }, { op: "delete", id: "b2" }]);
    expect(outcome).toMatchObject({ ok: true, changed: ["b1"], removed: ["b2"] });
    if (!outcome.ok) return;
    expect(outcome.blocks.map((block) => [block.text, block.by.kind, block.seq])).toEqual([["two", "guest", 2], ["Caption", "person", 1], ["Hi **there**", "guest", 2]]);
    expect(outcome.blocks[0]!.by).toEqual({ kind: "guest", id: "g1" });
  });

  it("are 1 to 50 in one write", () => {
    const some = (count: number) => Array.from({ length: count }, () => insert({ type: "divider" }));
    expect([codes(some(50)), codes(some(51)), codes([]), codes(null), codes({ length: 1 })]).toEqual(["ok", "bad_op", "bad_op", "bad_op", "bad_op"]);
  });

  it("are 64 KB in one write, in bytes and not in letters", () => {
    const text = (letter: string, length: number) => Array.from({ length: 4 }, () => insert({ type: "paragraph", text: letter.repeat(length) }));
    expect([codes(text("a", 16_000)), codes(text("a", 16_400)), codes(text("é", 9_000))]).toEqual(["ok", "too_big", "too_big"]);
  });

  it("hold nothing deeper than the cells of a table", () => {
    expect(codes([insert({ type: "table", rows: [["a", "b"], ["c", "d"]] })])).toBe("ok");
    expect(codes([insert({ type: "table", rows: [[["a"]]] })])).toBe("bad_op");
    expect(codes([insert({ type: "paragraph", text: JSON.parse("[".repeat(20_000) + "]".repeat(20_000)) as unknown })])).toBe("bad_op");
  });

  it("name no version of their own, and lose to a change made after their base", () => {
    for (const op of [{ op: "update", id: "b1", seen: 1, set: { text: "x" } }, { op: "delete", id: "b1", seen: 1 }, { op: "move", id: "b1", seen: undefined }]) expect(codes([op])).toBe("guest_seen");
    expect(codes([{ op: "delete", id: "b1" }], PLAIN, 0)).toBe("document_changed");
    for (const base of [2, -1, 0.5, Number.NaN]) expect(codes([{ op: "delete", id: "b1" }], PLAIN, base)).toBe("bad_seq");
  });

  it("carry no title and no field or op this version does not know", () => {
    expect(codes([{ ...insert({ type: "divider" }), title: "Mine" }])).toBe("guest_title");
    expect(codes([{ op: "title", title: "Mine" }])).toBe("bad_op");
    expect(codes([{ op: "constructor" }])).toBe("bad_op");
    expect(codes([{ ...insert({ type: "divider" }), by: ADA }])).toBe("bad_op");
    expect(codes([insert({ type: "paragraph", text: "x", by: ADA })])).toBe("bad_op");
    expect(codes([JSON.parse('{"op":"insert","block":{"type":"paragraph","__proto__":{"attachment":"a.png"}}}')])).toBe("bad_op");
    for (const op of [null, "insert", ["insert"], { op: "insert" }, { op: "update", id: "b1" }, { op: "update", id: "b1", set: [] }]) expect(codes([op])).toBe("bad_op");
  });

  it("hold no stored picture, and leave the pictures of the document alone", () => {
    for (const op of [
      insert({ type: "image", attachment: "a.png" }), insert({ type: "image", path: "chat:1" }), insert({ type: "paragraph", text: "x", attachment: "a.png" }), { op: "update", id: "b1", set: { attachment: "a.png" } },
      { op: "update", id: "b3", set: { text: "Mine" } }, { op: "update", id: "b3", set: { type: "paragraph" } }, { op: "delete", id: "b3" }, { op: "move", id: "b3", after: null },
    ]) expect(codes([op]), JSON.stringify(op)).toBe("guest_picture");
    expect([codes([insert({ type: "image" })]), codes([{ op: "update", id: "b1", set: { type: "image" } }])]).toEqual(["bad_block", "bad_block"]);
  });

  it("hold no picture from the web, however it is written", () => {
    const PICTURE = "![x](https://x.test/x.png)";
    for (const text of [PICTURE, `**a ${PICTURE}**`, `[a ${PICTURE}](https://x.test)`, `a\n\n${PICTURE}`, `$x^2 ${PICTURE}$`, `$\`$ ^ ${PICTURE} \`$`, "![x]\n\n[x]: https://x.test/x.png", "![x][y]\n\n[y]: <https://x.test/x.png>"]) {
      expect(says(text), text).toBe("guest_picture");
    }
    expect(says(`\`a\n- ${PICTURE} \``)).toBe("guest_picture");
    expect(codes([insert({ type: "heading", text: `\`a\n${PICTURE} \`` })])).toBe("guest_picture");
    for (const cell of [PICTURE, "![x\n\ny](https://x.test/x.png)", `\`a\r- ${PICTURE} \``]) expect(codes([insert({ type: "table", rows: [["a"], [cell]] })]), cell).toBe("guest_picture");
    for (const text of ["<img src=https://x.test/x.png>", "https://x.test/`a <img src=x> `", "a <b onclick=x>b</b>", "<!-- x -->", "<div\nx", "**<b>**", "<IMG src=x>", "\\\\<b>", "<img src=x"]) expect(says(text), text).toBe("guest_html");
  });

  it("start no code or formula that runs on into the next block", () => {
    for (const text of ["```", "a\n~~~", "```js", "- ```", "> 1. ```", "$$", "a\r  $$x", "```\ncode\n```"]) expect(says(text), text).toBe("guest_code");
    for (const text of ["```a```", "a ```", "$$x$$", "~~a~~", "costs $$"]) expect(says(text), text).toBe("ok");
    // Another person's text can start one, and then a code block is no shelter.
    const TAG = insert({ type: "code", text: "<img src=x>" });
    for (const text of ["```", "$$", "<!-- a", "- <pre>"]) expect(codes([TAG], doc({ type: "paragraph", text })), text).toBe("guest_html");
    expect(codes([TAG], doc({ type: "code", text: "```" }))).toBe("ok");
    const address = [insert({ type: "paragraph", text: "<https://x.test/onclick=y>" })];
    expect([codes(address), codes(address, doc({ type: "paragraph", text: "<pre>" }))]).toEqual(["ok", "guest_html"]);
  });

  it("hold nothing that one program shows as text and another as a tag, a picture or a link", () => {
    // Inline code after indented code, an escape that a bare address takes in, items that join, and cells without tables.
    expect([says("    `\n[a](file:///x) `"), says("    `\n<img src=x> `"), says("https://x.test/\\<img src=x>"), says("https://x.test/\\![x](https://x.test)")]).toEqual(["guest_link", "guest_html", "guest_html", "guest_picture"]);
    expect(codes([insert({ type: "numbered", text: "\n\n[a" }), insert({ type: "numbered", text: "](file:///x)" })])).toBe("guest_link");
    expect([codes([insert({ type: "table", rows: [["[a", "](file:///x)"]] })]), codes([insert({ type: "table", rows: [["`", "`<img src=x>`"]] })])]).toEqual(["guest_link", "guest_html"]);
  });

  it("take no time to read, whatever the text", () => {
    const slow = ["- ".repeat(9_000), "[^1] ".repeat(3_000), " ".repeat(19_000), "`".repeat(19_000), "](".repeat(1) + " ".repeat(19_000), `[a${"|a".repeat(4_500)}\n${"-|".repeat(4_500)}-`, "1".repeat(19_000), ">".repeat(19_000), "[^".repeat(9_000)];
    const start = performance.now();
    for (const text of slow) codes(Array.from({ length: 3 }, () => insert({ type: "paragraph", text })));
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("can show such text as code, but not turn it into text", () => {
    expect(says("a < b, 1 <2, a[0] (b) and `x`")).toBe("ok");
    expect(codes([insert({ type: "code", text: "<img src=x> ![x](y)", language: "html" })])).toBe("ok");
    expect(codes([{ op: "update", id: "b2", set: { type: "paragraph" } }])).toBe("guest_picture");
    expect(codes([{ op: "update", id: "b2", set: { language: "md" } }])).toBe("ok");
  });

  it("link to web and mail addresses only", () => {
    for (const text of ["[a](https://x.test)", "[a](http://x.test/?q=1)", "[a](mailto:a@x.test)", "<https://x.test>", "https://x.test and www.x.test and a@x.test", "[a](<https://x.test>) and [b]( HTTPS://x.test)", "[a] and [b] (c)"]) expect(says(text), text).toBe("ok");
    for (const address of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "java&#x73;cript:alert(1)", "data:text/html,x", "file:///etc/passwd", "seira://open", "tel:123", "vbscript:x", "/api/config", "//x.test", "#a", "a.md", ""]) {
      expect(says(`[a](${address})`), address).toBe("guest_link");
    }
    expect([says("<seira:open>"), says("a\n\n[x]: javascript:alert(1)"), says("- a\n- [x]: https://x.test"), says("[^1]: file:///x")]).toEqual(["guest_html", "guest_link", "guest_link", "guest_link"]);
    expect([says("[a](\nhttps://x.test)"), says("[a](\nfile:///x)"), says("[a](https:&#47;x)")]).toEqual(["ok", "guest_link", "guest_link"]);
    expect(codes([insert({ type: "table", rows: [["a", "[a](file:///x)"]] })])).toBe("guest_link");
    expect(codes([insert({ type: "table", rows: [["a"], ["[a\n\nb](file:///x)"]] })])).toBe("guest_link");
    // A link in the Markdown file alone: in a nested item, and on a heading's second line.
    expect(codes([insert({ type: "bullet", indent: 4, text: "`a\n          - [a](file:///x) `" })])).toBe("guest_link");
    expect(codes([insert({ type: "heading", text: "`a\n[a](file:///x) `" })])).toBe("guest_link");
    expect([says("`a\n- [a](file:///x) `"), says("$`$ ^ [a](file:///x) `$")]).toEqual(["guest_link", "guest_link"]);
    const linked = doc({ type: "code", text: "[a](file:///x)" }, { type: "todo", text: "[a](notes.md)" });
    expect(codes([{ op: "update", id: "b1", set: { type: "bullet" } }], linked)).toBe("guest_link");
    // A box can be ticked beside a link that was there before.
    expect(codes([{ op: "update", id: "b2", set: { checked: true } }], linked)).toBe("ok");
    expect(codes([{ op: "update", id: "b2", set: { text: "[b](notes.md)" } }], linked)).toBe("guest_link");
  });

  it("stop at 90% of the document's blocks and size", () => {
    const blocks = (count: number) => doc(...Array.from({ length: count }, () => ({ type: "divider" as const })));
    expect([codes([insert({ type: "divider" })], blocks(L.blocks * 0.9 - 1)), codes([insert({ type: "divider" })], blocks(L.blocks * 0.9))]).toEqual(["ok", "too_big"]);
    const long = (count: number) => doc(...Array.from({ length: count }, () => ({ type: "paragraph" as const, text: "a".repeat(17_900) })));
    expect([codes([insert({ type: "paragraph", text: "a".repeat(15_000) })], long(49)), codes([insert({ type: "paragraph", text: "a".repeat(19_000) })], long(50))]).toEqual(["ok", "too_big"]);
  });

  it("change nothing when one of them is refused", () => {
    const before = structuredClone(PLAIN);
    expect(apply([{ op: "update", id: "b1", set: { text: "x" } }, insert({ type: "paragraph", text: "[a](file:///x)" })])).toEqual({ ok: false, refused: [expect.objectContaining({ index: 1, code: "guest_link" })] });
    expect(PLAIN).toEqual(before);
  });
});
