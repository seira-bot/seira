import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "./ChatMarkdown";

const render = (text: string) => renderToStaticMarkup(createElement(ChatMarkdown, { text }));
const anchors = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map((match) => [match[1], match[2]]);

describe("Slack link markup", () => {
  it("links the label to the address when the label is one word", () => {
    const html = render("See <https://example.com/docs|docs> now.");
    expect(anchors(html)).toEqual([["https://example.com/docs", "docs"]]);
    expect(html).toContain("See <a ");
    expect(html).toContain("</a> now.</p>");
  });

  it("links the label to the address when the label has spaces", () => {
    const html = render("See <https://example.com/docs?a=1&b=2|the full docs> now.");
    expect(anchors(html)).toEqual([["https://example.com/docs?a=1&amp;b=2", "the full docs"]]);
    expect(html).toContain("</a> now.</p>");
    expect(html).not.toContain("&lt;");
  });

  it("links two markups in one line", () => {
    const html = render("<https://a.example|one> and <https://b.example|two words>");
    expect(anchors(html)).toEqual([["https://a.example", "one"], ["https://b.example", "two words"]]);
  });

  it("works inside a list item and a quote", () => {
    expect(anchors(render("- <https://a.example|first item>"))).toEqual([["https://a.example", "first item"]]);
    expect(anchors(render("> <https://a.example|quoted link>"))).toEqual([["https://a.example", "quoted link"]]);
  });

  it("keeps a plain <https://example.com> autolink as it was", () => {
    expect(anchors(render("See <https://example.com> now."))).toEqual([["https://example.com", "https://example.com"]]);
  });

  it("leaves code alone", () => {
    const html = render("Inline `<https://example.com|x y>` and\n\n```\n<https://example.com|x y>\n```");
    expect(html).not.toContain("<a ");
    expect(html.match(/&lt;https:\/\/example\.com\|x y&gt;/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("does not link other schemes or markup without a label", () => {
    for (const text of ["Bad <javascript:alert(1)|click me>", "Bad <ftp://example.com|files>", "Open <https://example.com|> now", "Open <https://example.com|   > now"]) {
      const html = render(text);
      expect(html, text).not.toMatch(/href="(?:javascript|ftp):/);
      // An empty label leaves a plain link that ends in an encoded "|" (%7C), which a URL host cannot hold.
      expect(anchors(html).filter(([href]) => new URL(String(href).replace(/%7C$/, "")).hostname !== "example.com"), text).toEqual([]);
    }
  });

  it("keeps raw HTML in a label as text", () => {
    const html = render("<https://example.com|<b>x</b>> and <https://example.com|a <img src=x onerror=alert(1)>>");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<img");
  });
});

describe("small headings", () => {
  it("draws ##### and ###### at the size of ###", () => {
    const html = render("### Three\n\n##### Five\n\n###### Six");
    const classes = [...html.matchAll(/<div dir="ltr" class="([^"]*)">(Three|Five|Six)</g)].map((match) => match[1]);
    expect(classes).toEqual(["mt-1.5 font-semibold", "mt-1.5 font-semibold", "mt-1.5 font-semibold"]);
  });
});
