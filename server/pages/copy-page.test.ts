import { Window } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";

import type { DocumentBlockContent, DocumentState } from "../../shared/document.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK } from "../../shared/redact.ts";
import { cellAddress, type SheetState, type SheetTab } from "../../shared/sheet.ts";
import { DOCX_PICTURE_BYTES } from "../documents/docx.ts";
import { jpegFixture, pngFixture } from "../testing/picture-fixture.ts";
import { copyPage, CopyTooBig, printPage } from "./copy-page.ts";

const by = { kind: "person", id: "p_adaadaadaadaadaadaada1" } as const;
const KEY = `sk-${"a1B2".repeat(8)}`;
const KEY_LINES = Array.from({ length: 5 }, (_, at) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw${at}`);
const KEY_FILE = ["-----BEGIN PRIVATE KEY-----", ...KEY_LINES, "-----END PRIVATE KEY-----"];
const shownLines = (html: string) => KEY_LINES.filter((line) => html.includes(line));
const PASSWORD = "hunter2hunter2";
const HIDDEN = expect.stringMatching(/^«redacted \d+ chars»$/);
/** The key read down the first column and on down the second, as a long list wraps. */
const WRAPPED = [[0, 4], [1, 5], [2, 6], [3, 7]].map((row) => row.map((at) => KEY_FILE[at] ?? "mine"));
const windows: Window[] = [];
afterEach(async () => { for (const window of windows.splice(0)) await window.happyDOM.close(); });

const document = (blocks: DocumentBlockContent[], title = "Launch brief"): DocumentState => ({
  id: "doc_0123456789abcdef", threadId: "thread-secret-1", title, seq: 41, blockCount: blocks.length, createdBy: by, createdAt: 1, updatedAt: 2,
  blocks: blocks.map((block, index) => ({ ...block, id: `b${index}x`, seq: 41, by })),
});
const tab = (name: string, cells: Record<string, string>, more: Partial<SheetTab> = {}): SheetTab => ({
  id: `t${name.length}`, name, rows: 5_000, columns: 200, seq: 7, by, cells: Object.fromEntries(Object.entries(cells).map(([at, v]) => [at, { v, seq: 7, by }])), ...more,
});
const sheet = (...tabs: SheetTab[]): SheetState => ({ id: "sht_0123456789abcdef", threadId: "thread-secret-1", title: "Costs", seq: 7, tabCount: tabs.length, createdBy: by, createdAt: 1, updatedAt: 2, tabs });

function parsed(html: string) {
  const window = new Window();
  windows.push(window);
  const page = new window.DOMParser().parseFromString(html, "text/html");
  const texts = (selector: string) => [...page.querySelectorAll(selector)].map((one) => one.textContent);
  /** All that the page says, as a reader and as a program sees it: its text, every attribute, and each address decoded. */
  const says = () => [html, page.documentElement.textContent, ...[...page.querySelectorAll("*")].flatMap((one) => [...one.attributes].flatMap(({ value }) => [value, decodeURI(value ?? "")]))].join("\n");
  return { html, page, texts, says };
}
function open(original: DocumentState | SheetState, language = "en") {
  const built = copyPage(original, language);
  return { ...built, ...parsed(built.files[0]!.data.toString()) };
}

describe("a document to print", () => {
  const picture = (attachment: string, text = "", more: Partial<DocumentBlockContent> = {}): DocumentBlockContent => ({ type: "image", attachment, text, ...more });

  it("shows its pictures at their width, with nothing loaded and nothing that runs", () => {
    const store: Record<string, Buffer> = { "a.png": pngFixture(20, 10), "b.jpg": jpegFixture(8, 4) };
    const { page, texts, html } = parsed(printPage(document([picture("a.png", 'Sales <b>& "costs"</b>', { width: 40 }), picture("b.jpg")]), "en", (name) => store[name] ?? null));
    const [first, second] = [...page.querySelectorAll("figure img")];
    expect(first!.getAttribute("src")).toBe(`data:image/png;base64,${store["a.png"]!.toString("base64")}`);
    expect(first!.getAttribute("alt")).toBe('Sales <b>& "costs"</b>');
    expect(first!.getAttribute("style")).toBe("width:40%");
    expect(second!.getAttribute("src")).toMatch(/^data:image\/jpeg;base64,/);
    expect(second!.hasAttribute("style")).toBe(false);
    expect(texts("figcaption")).toEqual(['Sales <b>& "costs"</b>']);
    expect(page.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!.split("; ")).toEqual(expect.arrayContaining(["default-src 'none'", "img-src data:"]));
    expect(html).not.toMatch(/<script|https?:\/\//);
  });

  it("shows a picture that is gone, of another kind or past the size of one download as its caption", () => {
    const large = Buffer.concat([pngFixture(2, 2), Buffer.alloc(DOCX_PICTURE_BYTES / 2)]);
    const store: Record<string, Buffer> = { "page.png": Buffer.from("<svg onload=alert(1)>"), "large.png": large };
    const read = (name: string, most: number) => (store[name] && store[name].length <= most ? store[name] : null);
    const { page, texts } = parsed(printPage(document([picture("gone.png", "Gone"), picture("page.png", "A page"), picture("large.png", "One"), picture("large.png", "Two")]), "en", read));
    expect(texts(".missing")).toEqual(["[Not shown in this copy: Gone]", "[Not shown in this copy: A page]", "[Not shown in this copy: Two]"]);
    expect(page.querySelectorAll("img")).toHaveLength(1);
  });

  it("holds the whole text of the document, as its other downloads do", () => {
    const { texts } = parsed(printPage(document([{ type: "paragraph", text: `Use **${KEY}**` }, { type: "todo", text: "Send", checked: true }], "The key"), "en", () => null));
    expect(texts("h1, title, main p, main li")).toEqual(["The key", "The key", `Use ${KEY}`, "Send"]);
    expect(texts("time")).toEqual([]);
  });

  it("gives a column of a table room for its longest word, and makes the letters smaller before many words break", () => {
    const table = (rows: string[][]) => {
      const { page } = parsed(printPage(document([{ type: "table", rows }]), "en", () => null));
      return { small: page.querySelector("table")!.classList.contains("small"), widths: [...page.querySelectorAll("th")].map((cell) => Number(/calc\((\d+)ch/.exec(cell.getAttribute("style")!)![1]) - 1) };
    };
    expect(table([["Item", "Pieces", "Note"], ["Bread", "7", "Ordered on Monday"]])).toEqual({ small: false, widths: [5, 6, 7] });
    const address = `https://example.com/${"a".repeat(200)}`, long = table([["Item", "Address"], ["Bread", address]]);
    expect(long.small).toBe(false);
    expect(long.widths[0]).toBe(5);
    expect(long.widths[1]).toBeLessThan(74);
    const many = table([Array.from({ length: 12 }, () => "Department"), Array.from({ length: 12 }, () => "")]);
    expect(many).toEqual({ small: true, widths: Array.from({ length: 12 }, () => 5) });
    expect(open(document([{ type: "table", rows: [["Item"], ["Bread"]] }])).html).not.toContain("min-width:calc");
  });

  it("has no tag that the desktop app refuses, also when the document writes about one", () => {
    const about = '<link rel="dns-prefetch" href="//x.example"><iframe srcdoc="x"></iframe><object data="x"><embed src="x">';
    const { html, texts } = parsed(printPage(document([{ type: "paragraph", text: about }, { type: "code", text: about }, picture("gone.png", about), picture("a.png", about), { type: "table", rows: [[about]] }], about), "en", (name) => (name === "a.png" ? pngFixture(2, 2) : null)));
    expect(html).not.toMatch(/<(?:link|i?frame|object|embed)\b/i);
    expect(texts("pre, th")).toEqual([about, about]);
  });
});

describe("a document as a page", () => {
  it("shows every kind of block, with its inline marks and links", () => {
    const { page, texts, files } = open(document([
      { type: "heading", level: 2, text: "Plan" }, { type: "paragraph", text: "Ship **Friday** with *care* and `npm test`.\nSee https://example.com/a_(b)." },
      { type: "quote", text: "Done is better" }, { type: "code", text: "if (a < b) {\n  go();\n}" }, { type: "divider" },
      { type: "todo", text: "Write", checked: true }, { type: "todo", text: "Send" }, { type: "table", rows: [["Item", "Cost"], ["Bread", "[4](https://example.com/4)"]] },
    ]));
    expect(files.map((file) => file.path)).toEqual(["index.html"]);
    expect(texts("h1, title")).toEqual(["Launch brief", "Launch brief"]);
    expect(texts("h3")).toEqual(["Plan"]);
    expect([texts("strong"), texts("em"), texts("p code"), texts("blockquote")]).toEqual([["Friday"], ["care"], ["npm test"], ["Done is better"]]);
    expect(texts("pre")).toEqual(["if (a < b) {\n  go();\n}"]);
    expect(page.querySelectorAll("p br, hr")).toHaveLength(2);
    expect([...page.querySelectorAll("li input")].map((box) => box.hasAttribute("checked"))).toEqual([true, false]);
    expect(texts("li s")).toEqual(["Write"]);
    expect([texts("th"), texts("td")]).toEqual([["Item", "Cost"], ["Bread", "4"]]);
    expect([...page.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://example.com/a_(b)", "https://example.com/4"]);
  });

  it("shows formatted text as the editor does: struck, marks in marks, bare addresses, cells, and a formula as it was typed", () => {
    const { page, texts } = open(document([
      { type: "paragraph", text: "~~old **price**~~ is ~one~ $5 to $6, see www.example.com or ada@example.com." },
      { type: "paragraph", text: "[the **whole** plan](https://example.com/plan) and $x^*_1 + \\{y^*_2\\}$" },
      { type: "table", rows: [["**Item**", "~~Was~~"], ["*Bread* and `jam`", "a &#124; b"]] },
    ]));
    expect(texts("p")).toEqual(["old price is ~one~ $5 to $6, see www.example.com or ada@example.com.", "the whole plan and $x^*_1 + \\{y^*_2\\}$"]);
    expect([texts("p s").join(""), texts("p strong")]).toEqual(["old price", ["price", "whole"]]);
    expect([...page.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["www.example.com", "http://www.example.com/"], ["ada@example.com", "mailto:ada@example.com"], ["the whole plan", "https://example.com/plan"],
    ]);
    expect([texts("th strong"), texts("th s"), texts("td em"), texts("td code"), texts("td")]).toEqual([["Item"], ["Was"], ["Bread"], ["jam"], ["Bread and jam", "a | b"]]);
  });

  it("nests lists by depth, and numbers them as the editor does", () => {
    const { page } = open(document([
      { type: "numbered", text: "one" }, { type: "bullet", text: "a", indent: 1 }, { type: "numbered", text: "two" }, { type: "bullet", text: "b" }, { type: "numbered", text: "three" },
      { type: "numbered", text: "in", indent: 1 }, { type: "bullet", text: "c" }, { type: "numbered", text: "in again", indent: 1 },
      { type: "paragraph", text: "break" }, { type: "numbered", text: "again" }, { type: "numbered", text: "deep", indent: 2 },
    ]));
    const items = [...page.querySelectorAll("li:not(.plain)")].map((item) => [item.firstChild?.textContent, item.getAttribute("value"), item.parentElement!.tagName]);
    expect(items).toEqual([["one", "1", "OL"], ["a", null, "UL"], ["two", "2", "OL"], ["b", null, "UL"], ["three", "3", "OL"], ["in", "1", "OL"], ["c", null, "UL"], ["in again", "1", "OL"],
      ["again", "1", "OL"], ["deep", "1", "OL"]]);
    expect(page.querySelector("li li")!.closest("ol")!.firstElementChild!.firstChild!.textContent).toBe("one");
  });

  it("runs nothing and loads nothing, whatever its text says", () => {
    const { html, page, texts } = open(document([
      { type: "paragraph", text: `<img src=x onerror=alert(1)><script>alert(2)</script> ![pic](https://track.example/p.png) [a](javascript:alert(3)) [b](data:text/html,x) [c](file:///etc/passwd) [d](/api/bots) [e](mailto:ada@example.com)` },
      { type: "code", text: "</pre><script>alert(4)</script>" }, { type: "table", rows: [["</th><script>alert(5)</script>"]] },
    ], "</title><script>alert(6)</script>"));
    expect(page.querySelectorAll("script, img, iframe, object, embed, link, form, [src], [onerror]")).toHaveLength(0);
    expect([...page.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["mailto:ada@example.com"]);
    expect(texts("p")[0]).toContain("<img src=x onerror=alert(1)>");
    expect(texts("title")).toEqual(["</title><script>alert(6)</script>"]);
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"`);
  });

  it("puts a plain line in the place of a picture and of a block it doesn't know, never what they hold", () => {
    const { html, page, texts } = open(document([
      { type: "paragraph", text: "before ![Our **shop**](/api/attachments/b7c8d9.png)" }, { type: "image", attachment: "a1b2c3.png", text: "Our <b onclick=x>shop</b>", width: 50 }, { type: "image", attachment: "d4e5f6.png" },
      { type: "chart" as "image", text: "Sales", html: "<i>raw</i>" } as DocumentBlockContent, { type: "paragraph", text: "after" },
    ]));
    expect(texts("p")).toEqual(["before [Not shown in this copy: Our **shop**]", "[Not shown in this copy: Our <b onclick=x>shop</b>]", "[Not shown in this copy]", "[Not shown in this copy: Sales]", "after"]);
    expect(page.querySelectorAll("b, i, img, strong")).toHaveLength(0);
    expect(html).not.toMatch(/a1b2c3|b7c8d9|d4e5f6|raw/);
  });

  it("names nobody and nothing of the chat it comes from", () => {
    const { html } = open(document([{ type: "paragraph", text: "Hello" }]));
    for (const inside of ["doc_0123456789abcdef", "thread-secret-1", "b0x", by.id]) expect(html).not.toContain(inside);
  });

  it("hides what looks like a key, also when marks split it from a plain look, and says so", () => {
    const hidden = open(document([{ type: "paragraph", text: `Use ${KEY} today` }, { type: "code", text: `KEY=${KEY}` }, { type: "table", rows: [["Key"], [KEY.replace("-", "\\-")]] }], `Keys ${KEY}`));
    expect(hidden.masked).toBe(true);
    expect(hidden.title).not.toContain(KEY);
    expect(hidden.page.documentElement.textContent).not.toContain(KEY);
    expect(open(document([{ type: "paragraph", text: "Nothing here" }])).masked).toBe(false);
  });

  /** A secret, and a text in which its look gives it away. */
  const KNOWN: Array<[secret: string, text: string]> = [
    ...["postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "ftp", "smtp", "https"].map((scheme): [string, string] => [PASSWORD, `${scheme}://ada:${PASSWORD}@db.example.com:5432/shop`]),
    [PASSWORD, `redis://:${PASSWORD}@cache.example.com:6379/0`], ["toor", "mysql://root:toor@db.example.com/shop"], ["pa.ss-w0rd!x", "ftp://ada:pa.ss-w0rd!x@files.example.com"],
    [PASSWORD, `password=${PASSWORD}@host.example.com`], [PASSWORD, `password: ${PASSWORD}`], [PASSWORD, `--password ${PASSWORD}`], [KEY, `key**${KEY}**`], [KEY, `**${KEY}**key`],
    [KEY, `See [the key](https://example.com/?k=${KEY})`], ["AKIAIOSFODNN7EXAMPLE", "[AKIAIOSFODNN7EXAMPLE](mailto:AKIAIOSFODNN7EXAMPLE@example.com)"], [PASSWORD, `[db](https://ada:${PASSWORD}@example.com/x)`],
    [PASSWORD, `[db](https://example.com/?next=postgres%3A%2F%2Fada%3A${PASSWORD}%40db)`],
  ];
  const KINDS: Array<(text: string) => DocumentBlockContent> = [
    (text) => ({ type: "paragraph", text }), (text) => ({ type: "heading", level: 2, text }), (text) => ({ type: "bullet", text }), (text) => ({ type: "numbered", text, indent: 1 }), (text) => ({ type: "todo", text, checked: true }),
    (text) => ({ type: "quote", text }), (text) => ({ type: "table", rows: [["Name", text], [text, "x"]] }),
  ];

  it.each(KNOWN)("says %s nowhere, in no kind of block and in no attribute: %s", (secret, text) => {
    for (const kind of KINDS) {
      const { says, masked, texts } = open(document([kind(`Before ${text} after`), { type: "paragraph", text: "Unchanged" }]));
      expect(says(), JSON.stringify(kind(""))).not.toContain(secret);
      expect(masked).toBe(true);
      expect(texts("p").at(-1)).toBe("Unchanged");
    }
  });

  it("hides a secret that its look gives away in one place everywhere else too: the title, an address, a cell, code and a caption", () => {
    const { says, texts, page } = open(document([
      { type: "paragraph", text: `Sign in with postgres://ada:${PASSWORD}@db.example.com.` }, { type: "paragraph", text: `Ada types ${PASSWORD}, see [the board](https://example.com/b/${PASSWORD}) or [the plan](https://example.com/plan).` },
      { type: "table", rows: [["Note"], [`it was ${PASSWORD}`]] }, { type: "code", text: `login ada ${PASSWORD}` }, { type: "image", attachment: "a.png", text: `The ${PASSWORD} screen` },
    ], `Ada, ${PASSWORD}`));
    expect(says()).not.toContain(PASSWORD);
    expect(texts("p")[1]).toMatch(/^Ada types «redacted 14 chars», see the board or the plan\.$/);
    expect([...page.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://example.com/plan"]);
  });

  it("leaves a word alone elsewhere when only the name before it ends in key, unless it looks like a key", () => {
    const plain = open(document([{ type: "code", text: "partition_key=us-east-1\ncache_key=v2.1.0-beta" }, { type: "paragraph", text: "v2.1.0-beta runs in us-east-1" }]));
    expect(plain.texts("p")).toEqual(["v2.1.0-beta runs in us-east-1"]);
    for (const name of ["partition_key", "API_KEY", "secret-key"]) expect(open(document([{ type: "code", text: `${name}=a1b2c3d4e5` }, { type: "paragraph", text: "It is a1b2c3d4e5" }])).says(), name).not.toContain("a1b2c3d4e5");
    expect(open(document([{ type: "code", text: "API_KEY=blue-Kettle7" }, { type: "paragraph", text: "It is blue-Kettle7" }])).says()).not.toContain("blue-Kettle7");
  });

  it("asks for a look at the copy when nothing was hidden and the original still mentions a password", () => {
    const asked = (text: string) => open(document([{ type: "paragraph", text }])).check;
    for (const text of ["The password is on the door", "Password: hunter2", "Passwords below", "Das WLAN-Passwort steht dort", "A senha fica com a Ada", "管理员密码在门上", "Your PIN comes by mail"]) expect(asked(text), text).toBe(true);
    for (const text of ["Bread and cake", "Pin the note", "Uma resenha que ela desenha", "Una parola di più"]) expect(asked(text), text).toBe(false);
    expect(open(document([{ type: "paragraph", text: `password: ${PASSWORD}` }])).check).toBe(false);
    expect(open(sheet(tab("Rules", { A1: "Password rules" }))).check).toBe(true);
  });

  it("hides a password that Seira keeps for the person, in the text and in an address, and leaves the other texts whole", () => {
    const remove = addHeldSecretScrubber((text) => text.split("kittens").join(HELD_SECRET_MASK));
    try {
      const { says, texts } = open(document([{ type: "paragraph", text: "Ask for **kittens** at [the door](https://example.com/kittens)" }, { type: "paragraph", text: "Nothing to hide" }, { type: "table", rows: [["Word"], ["kittens"], ["dogs"]] }]));
      expect(says()).not.toContain("kittens");
      expect(texts("p")).toEqual([expect.stringMatching(/^Ask for «redacted 7 chars» at the door$/), "Nothing to hide"]);
      expect(texts("td")).toEqual([HIDDEN, "dogs"]);
    } finally {
      remove();
    }
  });

  it("hides a key only where it stands: signs such as * and ~ in the rest of the text stay, and so does formatting", () => {
    const commands = ["rm -rf ~/build/*", `call --with sk-${"a1B2".repeat(2)}*${"a1B2".repeat(4)}*`, "ls ~/`date`/*"].join("\n");
    const { texts, says } = open(document([{ type: "code", text: commands }, { type: "paragraph", text: `**Run** \\*this\\* with sk-${"a1B2".repeat(3)}\\*${"a1B2".repeat(3)} in *~/build*` }]));
    expect(says()).not.toContain("a1B2");
    expect(texts("pre")).toEqual([expect.stringMatching(/^rm -rf ~\/build\/\*\ncall --with «redacted \d+ chars»\*?\nls ~\/`date`\/\*$/)]);
    expect(texts("p")).toEqual([expect.stringMatching(/^Run \*this\* with «redacted \d+ chars» in ~\/build$/)]);
    expect([texts("p strong"), texts("p em")]).toEqual([["Run"], ["~/build"]]);
  });

  it.each<[string, DocumentBlockContent[]]>([
    ["a paragraph for each line", KEY_FILE.map((text) => ({ type: "paragraph", text }))],
    ["list items and code", KEY_FILE.map((text, at) => ({ type: at < 3 ? "bullet" : "code", text }))],
    ["a table row for each line", [{ type: "table", rows: [["Key", "Whose"], ...KEY_FILE.map((line) => [line, "mine"])] }]],
    ["a table read down its columns", [{ type: "table", rows: WRAPPED }]],
    ["a paragraph and then a table", [{ type: "paragraph", text: KEY_FILE.slice(0, 3).join("\n") }, { type: "table", rows: KEY_FILE.slice(3).map((line) => [line]) }]],
  ])("hides a private key over %s, from its first line to its last", (_how, blocks) => {
    const { html, masked, texts } = open(document([{ type: "paragraph", text: "Before it" }, ...blocks, { type: "paragraph", text: "After it" }]));
    expect(shownLines(html)).toEqual([]);
    expect(masked).toBe(true);
    expect([texts("p")[0], texts("p").at(-1)]).toEqual(["Before it", "After it"]);
  });

  it("hides all that follows a private key without a last line, and says so", () => {
    const { html, masked, cut, texts } = open(document([{ type: "paragraph", text: "Before it" }, ...KEY_FILE.slice(0, -1).map((text): DocumentBlockContent => ({ type: "paragraph", text })), { type: "table", rows: [[KEY_LINES[0]!, "x"]] }]));
    expect(shownLines(html)).toEqual([]);
    expect(masked).toBe(true);
    expect(cut).toBe(true);
    expect(texts("p")[0]).toBe("Before it");
    expect(open(document(KEY_FILE.map((text) => ({ type: "paragraph", text })))).cut).toBe(false);
  });

  it("hides a key that formatting splits, also in text shown as it was typed, and one in a link's address", () => {
    const half = "a1B2".repeat(3);
    for (const text of [`Use sk-${half}**${half}** today`, `Use sk-${half}*${half}*~~${half}~~`, `[sk-${half}](https://example.com)${half}`, `${"*a* ".repeat(600)}\nsk-${half}**${half}**\nend`,
      "password: **hunter2hunter2**", "[the file](https://ada:hunter2hunter2@example.com/x)"]) {
      const { html, masked } = open(document([{ type: "paragraph", text }]));
      expect(html, text.slice(0, 60)).not.toMatch(/a1B2|hunter2/);
      expect(masked).toBe(true);
    }
    expect(open(document([{ type: "paragraph", text: "Use **this** plan" }])).masked).toBe(false);
  });

  describe("in a table", () => {
    const rows = (...cells: string[][]) => open(document([{ type: "table", rows: cells }])).texts("th, td");

    it("hides every value under a heading that names a password, and no other cell", () => {
      expect(rows(["User", "Password", "Room"], ["ada", "correcthorsebattery", "North2B-east"], ["bob", "", "x"], ["eve", "hunter2", "y"], ["kim", "see the vault", "2026"]))
        .toEqual(["User", "Password", "Room", "ada", HIDDEN, "North2B-east", "bob", "", "x", "eve", HIDDEN, "y", "kim", HIDDEN, "2026"]);
      for (const name of ["**Passwords**", "Wi-Fi password", "User/password", "Password / PIN", "Passcode", "PWD", "Password (new)", "Password*"]) expect(rows(["Site", name], ["a", "kittens"], ["b", "dogs"]).filter((text) => !/redacted/.test(text!)), name).toHaveLength(4);
      expect(rows(["Password", "Token"], ["hunter2", "none"])).toEqual(["Password", "Token", HIDDEN, "none"]);
    });

    it("knows headings that end in a colon, and headings below a line of facts", () => {
      expect(rows(["User:", "Password:", "Room:"], ["ada", "kittens", "4"], ["eve", "hunter2", "5"])).toEqual(["User:", "Password:", "Room:", "ada", HIDDEN, "4", "eve", HIDDEN, "5"]);
      expect(rows(["Password:", "User:"], ["kittens", "ada"])).toEqual(["Password:", "User:", HIDDEN, "ada"]);
      expect(rows(["Team", "Kitchen", "May"], ["User", "Password", "Room"], ["ada", "correct horse", "4"], ["eve", PASSWORD, "5"])).toEqual(["Team", "Kitchen", "May", "User", "Password", "Room", "ada", HIDDEN, "4", "eve", HIDDEN, "5"]);
      // Not a heading for sure, and still nothing that looks like a password stays below it.
      expect(rows(["Team", "Kitchen"], ["Password", "User"], ["dogs", "ada"], [PASSWORD, "eve"]).at(-2)).toEqual(HIDDEN);
      expect(rows(["Team", "Kitchen", "May"], ["user_name", "user_password", "room"], ["ada", PASSWORD, "4"])).toEqual(["Team", "Kitchen", "May", "user_name", "user_password", "room", "ada", HIDDEN, "4"]);
    });

    it.each<[string, string[][], string[]]>([
      ["short codes below a line of facts", [["Office", "Berlin", "2026"], ["Name", "PIN", "Floor"], ["ada", "4821", "3"], ["eve", "7730", "4"]], ["4821", "7730"]],
      ["plain words below a line of facts", [["Team", "Kitchen", "May"], ["User", "Password", "Room"], ["ada", "kittens", "4"], ["eve", "dogs", "5"]], ["kittens", "dogs"]],
      ["a heading with a digit beside it", [["User", "Password", "2FA"], ["ada", "kittens", "yes"], ["eve", "dogs", "no"]], ["kittens", "dogs"]],
      ["a long heading beside it", [["Red", "Contraseña", "Observaciones"], ["Casa", "gatitos", "abajo"], ["Bar", "perros", ""]], ["gatitos", "perros"]],
      ["a table turned around", [["Network", "Office", "Guest"], ["Password", "sunshine", "welcome"], ["Floor", "one", "two"]], ["sunshine", "welcome"]],
      ["codes in a table turned around", [["Door", "Front", "Back"], ["PIN", "4821", "7730"], ["Floor", "one", "two"]], ["4821", "7730"]],
    ])("hides both below and beside a name that can be a heading or a label: %s", (_what, table, secrets) => {
      const shown = rows(...table);
      for (const secret of secrets) expect(shown).not.toContain(secret);
      // The first column names the rows, and it stays.
      for (const [name] of table) expect(shown).toContain(name);
    });

    it("keeps a numbered list in which a task ends in password, but for the cell beside that task", () => {
      expect(rows(["No.", "Task", "Who"], ["1", "Reset password", "Ada"], ["2", "Call the bank", "Bob"], ["3", "Order flour", "Kim"]))
        .toEqual(["No.", "Task", "Who", "1", "Reset password", HIDDEN, "2", "Call the bank", "Bob", "3", "Order flour", "Kim"]);
    });

    it.each(["Senha", "Passwort", "Kennwort", "Contraseña", "Mot de passe", "Kata sandi", "Hasło", "Parola", "Mật khẩu", "Пароль", "पासवर्ड", "パスワード", "비밀번호", "密码", "密碼", "PIN"])("knows %s as a heading and as a label, only as the whole cell", (name) => {
      expect(rows(["A", name], ["ada", "kittens"])).toEqual(["A", name, "ada", HIDDEN]);
      expect(rows(["A", "ada"], [`${name}:`, "kittens"])).toEqual(["A", "ada", `${name}:`, HIDDEN]);
      expect(rows(["A", `${name} 2 x`], ["ada", "kittens"])).toEqual(["A", `${name} 2 x`, "ada", "kittens"]);
    });

    it("hides the cell beside a label that names a password, and keeps the other labels", () => {
      expect(rows(["Wi-Fi password:", "kittens"], ["Room", "Office2026"])).toEqual(["Wi-Fi password:", HIDDEN, "Room", "Office2026"]);
      expect(rows(["User", "ada"], ["Password", "kittens", "new in May"], ["Room", "Office2026"])).toEqual(["User", "ada", "Password", HIDDEN, "new in May", "Room", "Office2026"]);
      expect(rows(["Password", "hunter2"], ["Room", "Kitchen"], ["Check-in", "15:00"])).toEqual(["Password", HIDDEN, "Room", "Kitchen", "Check-in", "15:00"]);
      // Emptied before it was shared, as a person does.
      expect(rows(["User", "ada"], ["Password", ""], ["Room", "Kitchen"], ["Password:", ""], ["Check-in", "15:00"]).filter(Boolean)).toEqual(["User", "ada", "Password", "Room", "Kitchen", "Password:", "Check-in", "15:00"]);
    });

    it("keeps what a table says about settings and columns, and hides the values in it", () => {
      const settings = [["Setting", "What it is"], ["SMTP_PASSWORD", "The password of the mailbox"], ["SEIRA_TOKEN", "Made at the first start"], ["S3_BUCKET_NAME", "Where files go"], ["COMPANION_E2E", "Runs one more test"], ["password_hash", "text"]];
      expect(rows(...settings)).toEqual(settings.flat());
      expect(rows(["Setting", "Value"], ["SMTP_PASSWORD", PASSWORD], ["db.password", "blue-Kettle7"], ["SEIRA_TOKEN", "a1b2c3d4e5f6"], ["S3_BUCKET_NAME", "files-2026"]))
        .toEqual(["Setting", "Value", "SMTP_PASSWORD", HIDDEN, "db.password", HIDDEN, "SEIRA_TOKEN", HIDDEN, "S3_BUCKET_NAME", "files-2026"]);
      expect(rows(["user_name", "user_password", "room"], ["ada", "kittens", "4"])).toEqual(["user_name", "user_password", "room", "ada", HIDDEN, "4"]);
    });

    it("hides the value below a label in a list of one column", () => {
      expect(rows(["Wi-Fi name:"], ["Casa"], ["Wi-Fi password:"], ["kittens"])).toEqual(["Wi-Fi name:", "Casa", "Wi-Fi password:", HIDDEN]);
      expect(rows(["Team", "Kitchen"], ["User", "Password"], ["ada", "hunter2"])).toEqual(["Team", "Kitchen", "User", "Password", "ada", HIDDEN]);
      expect(rows(["Team", "Kitchen", "May"], ["User", "Password", "Room"], ["ada", PASSWORD, "4"], ["eve", "kittens", "5"])).toEqual(["Team", "Kitchen", "May", "User", "Password", "Room", "ada", HIDDEN, "4", "eve", HIDDEN, "5"]);
    });

    it("hides under a name such as Token or API key only what looks like a key", () => {
      expect(rows(["Token", "Use"], ["color-red-500", "text"], ["a1b2c3d4e5f6", "bot"], ["spacing-4xl", "gap"], ["abcdefghijklmnop12", "job"])).toEqual(["Token", "Use", "color-red-500", "text", HIDDEN, "bot", "spacing-4xl", "gap", HIDDEN, "job"]);
      expect(rows(["API key", "9f8a7b6c5d"], ["Secret", "Santa party"])).toEqual(["API key", HIDDEN, "Secret", "Santa party"]);
      for (const plain of [[["Model", "Tokens", "Cost"], ["big", "12500000", "3.20"]], [["Key", "Summary"], ["PROJ-1234", "Bread"]], [["Secret", "Santa party"], ["Token", "https://example.com/tokens2"]], [["Password rules", "Length"], ["Strict", "12 letters"]]]) {
        expect(rows(...plain)).toEqual(plain.flat());
      }
    });
  });

  it("refuses one that is bigger than a page may be", () => {
    expect(() => copyPage(document(Array.from({ length: 400 }, () => ({ type: "code", text: "&".repeat(4_000) }))), "en")).toThrow(CopyTooBig);
  });

  // Each takes minutes when a pattern reads the same run again from every place in it. A healthy run takes milliseconds.
  it.each<[string, DocumentBlockContent[]]>([
    ["words under Token with no digit beside a letter", [{ type: "table", rows: [["Token"], ...Array.from({ length: 199 }, () => [`${"a".repeat(1_990)}-1`])] }]],
    ["values that are a run of signs", Array.from({ length: 45 }, () => ({ type: "code", text: `password=${"-".repeat(19_900)}a` }))],
    ["a name of a password in every cell", [{ type: "table", rows: Array.from({ length: 200 }, () => Array.from({ length: 20 }, () => "Password")) }]],
    ["5,000 names with many slashes", [{ type: "table", rows: Array.from({ length: 250 }, () => Array.from({ length: 20 }, () => `pwd${"/   ".repeat(14)}/`)) }]],
    ["5,000 cells of colons", [{ type: "table", rows: Array.from({ length: 250 }, () => Array.from({ length: 20 }, () => `${":".repeat(59)}a`)) }]],
    ["a link in every word, each hiding one", Array.from({ length: 40 }, () => ({ type: "paragraph", text: "[ab](https://example.com/a)*c*password=hunter2hunter2 ".repeat(150) }))],
  ])("takes a moment for %s", (_what, blocks) => {
    const start = performance.now();
    copyPage(document(blocks), "en");
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe("a sheet as a page", () => {
  it("shows what each cell shows, never its formula, in the column's format and the conversation's language", () => {
    const costs = tab("Costs", { A1: "Item", B1: "Price", A2: "Bread", B2: "1234.5", A3: "Total", B3: "=B2*2", C3: "=NOPE()", A4: "=B2>1", D2: "2026-12-25" }, {
      formats: { B: { kind: "currency", currency: "EUR", decimals: 2 } }, styles: { A1: { bold: true, fill: "yellow" }, A3: { align: "center" }, E9: { fill: "blue" } }, frozen: { rows: 1 },
    });
    const { page, texts, html } = open(sheet(costs), "de");
    expect(texts("thead th").slice(0, 2)).toEqual(["Item", "Price"]);
    const row = (index: number) => [...page.querySelectorAll("tbody tr")[index]!.children].map((cell) => cell.textContent);
    expect(row(0).slice(0, 2)).toEqual(["Bread", "1.234,50\u00a0€"]);
    expect(row(0)).toContain("2026-12-25");
    expect(row(1).slice(0, 3)).toEqual(["Total", "2.469,00\u00a0€", "#NAME?"]);
    expect(row(2)[0]).toBe("TRUE");
    expect(html).not.toMatch(/B2\*2|NOPE|thread-secret|sht_/);
    expect(page.querySelector("thead th")!.className).toBe("bold yellow");
    expect([...page.querySelectorAll("tbody .right")].map((cell) => cell.textContent)).toContain("1.234,50\u00a0€");
    expect(page.querySelectorAll("td.blue")).toHaveLength(1);
  });

  it("has every tab, one at a time by its name, and leaves cleared cells out", () => {
    const { page, texts } = open(sheet(tab("Costs", { A1: "x", A2: "" }), tab("March <b>", { B2: "y" }), tab("Empty tab", {})));
    expect(texts("label")).toEqual(["Costs", "March <b>", "Empty tab"]);
    expect([...page.querySelectorAll("label")].map((label) => page.getElementById(label.getAttribute("for")!)?.getAttribute("type"))).toEqual(["radio", "radio", "radio"]);
    expect(page.querySelectorAll("input[checked]")).toHaveLength(1);
    expect([...page.querySelectorAll("section")].map((section) => section.querySelectorAll("tr").length)).toEqual([1, 2, 0]);
  });

  it("stays small when one value is far from the rest, and keeps frozen columns apart", () => {
    const { page, files } = open(sheet(tab("Far", { A1: "near", GR5000: "far" }, { frozen: { columns: 2 } })));
    expect(files[0]!.data.byteLength).toBeLessThan(400_000);
    const last = page.querySelector("tr:last-child")!;
    expect([...last.children].map((cell) => [cell.textContent, cell.getAttribute("colspan")])).toEqual([["", null], ["", null], ["", "197"], ["far", null]]);
  });

  it("gives a column the room its longest number needs, and keeps the width of a column of text", () => {
    const widths = (cells: Record<string, string>) => [...open(sheet(tab("Sums", cells, { widths: { B: 60 } }))).page.querySelectorAll("col")].map((col) => Number.parseInt(col.getAttribute("style")!.replace("width:", ""), 10));
    const [text, number] = widths({ A1: "a long text that wraps in its column", B1: "12345678901234" });
    expect(text).toBe(104);
    expect(number).toBeGreaterThan(14 * 8);
    expect(widths({ B1: "7" })[1]).toBe(60);
  });

  it.each<[string, Record<string, string>]>([
    ["down a column", Object.fromEntries(KEY_FILE.map((line, row) => [cellAddress({ row, col: 0 }), line]))],
    ["along a row", Object.fromEntries(KEY_FILE.map((line, col) => [cellAddress({ row: 0, col }), line]))],
    ["down one column and on in the next", Object.fromEntries(WRAPPED.flatMap((row, at) => row.map((line, col) => [cellAddress({ row: at, col }), line])))],
  ])("hides a private key %s, from its first line to its last", (_how, cells) => {
    const { html, masked, texts } = open(sheet(tab("Keys", { ...cells, J20: "After it" }), tab("Costs", { A1: "Bread" })));
    expect(shownLines(html)).toEqual([]);
    expect(masked).toBe(true);
    expect(texts("td")).toEqual(expect.arrayContaining(["After it", "Bread"]));
  });

  it("hides all that follows a private key without a last line, on later tabs too", () => {
    const { html, texts } = open(sheet(tab("Keys", { A1: "Before it", ...Object.fromEntries(KEY_FILE.slice(0, -1).map((line, at) => [`A${at + 2}`, line])) }), tab("A later tab", { A1: KEY_LINES[0]! })));
    expect(shownLines(html)).toEqual([]);
    expect(texts("td")).toContain("Before it");
  });

  it("hides a password beside or below its name, and keeps numbers under a name such as Tokens", () => {
    const { texts, masked } = open(sheet(tab("Logins", { A1: "Everyone's logins", A2: "User", B2: "Password", C2: "Room", A3: "ada", B3: "hunter2", C3: "4", B5: "correct horse", D5: "API key", E5: "a1b2c3d4e5f6" })));
    expect(masked).toBe(true);
    expect(texts("td").filter(Boolean)).toEqual(["Everyone's logins", "User", "Password", "Room", "ada", HIDDEN, "4", HIDDEN, "API key", HIDDEN]);
    expect(open(sheet(tab("Use", { A1: "Model", B1: "Tokens", A2: "big", B2: "12500000" }))).masked).toBe(false);
  });

  it("hides what looks like a key in a cell, and only that cell", () => {
    const { page, masked } = open(sheet(tab("Keys", { A1: "Name", B1: KEY, C1: "42" })));
    expect(masked).toBe(true);
    expect([...page.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual(["Name", expect.stringContaining("redacted"), "42"]);
  });

  it("hides everything when one secret is repeated more often than on any real page", () => {
    const cells = Object.fromEntries(Array.from({ length: 1_000 }, (_, row) => [`A${row + 2}`, "hunter2a".repeat(600)])), start = performance.now();
    const { html, masked } = open(sheet(tab("Many", { A1: "password=hunter2a", B1: "Unrelated", ...cells })));
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(masked).toBe(true);
    expect(html).not.toMatch(/hunter2a|Unrelated/);
  });

  it("reads the cells before many names in a row only once", () => {
    const cells: Record<string, string> = {}, long = "word ".repeat(990);
    for (let row = 0; row < 400; row += 3) for (let col = 0; col < 190; col += 1) {
      cells[cellAddress({ row, col })] = "a";
      cells[cellAddress({ row: row + 1, col })] = col < 10 ? long : "PIN";
    }
    const start = performance.now();
    expect(() => copyPage(sheet(tab("Names", cells)), "en")).toThrow(CopyTooBig);
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("refuses one that is bigger than a page may be", () => {
    const cells = Object.fromEntries(Array.from({ length: 1_200 }, (_, row) => [`A${row + 1}`, "x".repeat(5_000)]));
    expect(() => copyPage(sheet(tab("Long", cells)), "en")).toThrow(CopyTooBig);
  });
});
