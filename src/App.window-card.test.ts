import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const app = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

// Element.scrollIntoView scrolls every ancestor that can scroll, and script can scroll an `overflow: hidden` box. The
// page and the framed window's card must clip instead, or opening a pane slides the whole app up behind the top bar.
it("the framed window's card clips and cannot be scrolled by script", () => {
  const card = /data-window-card=[\s\S]*?className=\{framed \? "([^"]+)"/.exec(app);
  expect(card).not.toBeNull();
  const classes = card![1].split(/\s+/);
  expect(classes).toContain("overflow-clip");
  expect(classes).not.toContain("overflow-hidden");
});

it("the page itself clips too", () => {
  expect(css).toMatch(/html\s*\{\s*overflow:\s*clip;/);
});
