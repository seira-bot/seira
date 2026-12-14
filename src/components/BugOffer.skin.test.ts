import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { SEIRA_COLORS, type SeiraColor } from "@/lib/mascot";
import { userBubbleStyle } from "@/lib/user-bubble-tone";
import type { BugDraftView } from "../../shared/bug-offer";
import { BugDraftPanel } from "./BugOffer";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "styles.css"), "utf8");
const blocks = (selector: string) =>
  [...css.matchAll(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "gm"))].map((match) => match[1]);

const view: BugDraftView = {
  id: "d1", from: "devs", by: "Pippa", state: "offer",
  title: "Reading a sheet fails", description: "Reading one sheet stopped with an error inside Seira.",
  diagnostics: "Seira 0.1.207 on Linux",
  included: { version: "0.1.207", platform: "Linux", activity: 3 },
  direct: true, formUrl: "https://github.com/seira-bot/seira/issues/new?title=x",
};

describe("a bug report draft inside the person's coloured bubble", () => {
  it("paints with the skin's colours, not the bubble's tone", () => {
    const html = renderToStaticMarkup(createElement(BugDraftPanel, { initialView: view, onClose: () => undefined }));
    expect(html).toMatch(/role="region"[^>]*class="skin-surface /);
  });

  it("gets back every colour a coloured bubble sets, in every bubble colour", () => {
    const alias = blocks(":root").find((block) => block.includes("--skin-color-"));
    const [surface] = blocks(".skin-surface");
    expect(alias).toBeDefined();
    expect(surface).toBeDefined();
    for (const color of Object.keys(SEIRA_COLORS) as SeiraColor[]) {
      const tokens = Object.keys(userBubbleStyle(color)).filter((key) => key.startsWith("--color-"));
      expect(tokens.length, color).toBeGreaterThan(10);
      for (const token of tokens) {
        const kept = `--skin-${token.slice(2)}`;
        expect(alias, `${color} ${token}`).toContain(`${kept}: var(${token});`);
        expect(surface, `${color} ${token}`).toContain(`${token}: var(${kept});`);
      }
    }
  });
});
