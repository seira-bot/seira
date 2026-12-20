import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "./ChatMarkdown";

// The bundled skill in skills/chat-formatting tells bots what this renderer shows. Each mark it names is rendered
// here, so a renderer change that drops one fails this test until the skill says so too.
const guide = readFileSync(join(process.cwd(), "skills", "chat-formatting", "SKILL.md"), "utf8");
const render = (text: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text }));

describe("the chat-formatting skill against the renderer", () => {
  it("names only marks that render as formatting", () => {
    const shown: [string, string, RegExp][] = [
      ["`**key point**`", "**key point**", /<strong>key point<\/strong>/],
      ["`_aside_`", "_aside_", /<em>aside<\/em>/],
      ["`` `npm test` ``", "`npm test`", /<code[^>]*title="Copy code"[^>]*>npm test<\/code>/],
      ["```` ```ts ````", "```ts\nconst a = 1;\n```", /data-look="code-block"[\s\S]*aria-label="Copy code"/],
      ["`- item`", "- item\n  - nested", /<ul[^>]*>\s*<li>item\s*<ul[^>]*>\s*<li>nested<\/li>/],
      ["`1. step`", "1. step", /<ol[^>]*>\s*<li>step<\/li>/],
      ["`- [ ] todo`", "- [ ] todo\n- [x] done", /<input type="checkbox" disabled=""\/> todo[\s\S]*<input type="checkbox" disabled="" checked=""\/> done/],
      ["`> quoted text`", "> quoted text", /<blockquote[^>]*>\s*<p[^>]*>quoted text<\/p>/],
      ["`[the docs](https://example.com/docs)`", "[the docs](https://example.com/docs)", /<a href="https:\/\/example\.com\/docs"[^>]*>the docs<\/a>/],
      ["`<https://example.com/docs|the docs>`", "<https://example.com/docs|the docs>", /<a href="https:\/\/example\.com\/docs"[^>]*>the docs<\/a>/],
      ["`https://example.com` on its own", "https://example.com", /<a href="https:\/\/example\.com"[^>]*>https:\/\/example\.com<\/a>/],
      ["`# `, `## ` or `### `", "# One\n## Two\n### Three", /md-heading[^>]*>One<\/div>[\s\S]*md-heading[^>]*>Two<\/div>[\s\S]*font-semibold">Three<\/div>/],
      ["`| --- | --- |`", "| a | b |\n| --- | --- |\n| 1 | 2 |", /aria-label="Copy table"[\s\S]*<table/],
      ["`---` on its own line", "above\n\n---\n\nbelow", /<hr /],
      ["One line break", "one\ntwo", /one<br\/>\ntwo/],
      ["`~~ending~~`", "~~ending~~", /aria-label="Reveal spoiler"/],
    ];
    for (const [named, source, html] of shown) {
      expect(guide, named).toContain(named);
      expect(render(source), source).toMatch(html);
    }
  });

  it("says what stays plain, and the renderer leaves it plain", () => {
    const plain: [string, string, RegExp][] = [
      ["`*word*` shows in italic", "*word*", /<em>word<\/em>/],
      ["a single `~` shows as itself", "~word~", /<p[^>]*>~word~<\/p>/],
      ["`<b>`, `<u>`, `<br>`", "<b>bold</b> <u>under</u>", /&lt;b&gt;bold&lt;\/b&gt; &lt;u&gt;under&lt;\/u&gt;/],
      ["`==text==`", "==text==", /<p[^>]*>==text==<\/p>/],
      ["`:smile:`", ":smile:", /<p[^>]*>:smile:<\/p>/],
      ["`2*3*4`", "2*3*4", /2<em>3<\/em>4/],
      ["`####` and deeper look the same as `###`", "### three\n\n#### four", /font-semibold">three<\/div>\s*<div[^>]*class="mt-1\.5 font-semibold">four<\/div>/],
      ["`#topic` and `#994` stay plain text", "#topic and #994", /<p[^>]*>#topic and #994<\/p>/],
    ];
    for (const [named, source, html] of plain) {
      expect(guide, named).toContain(named);
      expect(render(source), source).toMatch(html);
    }
  });
});
