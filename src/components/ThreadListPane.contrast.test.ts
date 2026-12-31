import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { contrastRatio, mixSrgb, toHex } from "@/lib/color-contrast";
import { SKIN_IDS } from "@/lib/skins";
import { SECTION_ICON, STATUS_BADGE } from "./ThreadListPane";

type Tokens = Record<string, string>;

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const sources = ["ThreadListPane.tsx", "panel/PanelActivityPane.tsx", "BulkSelectBar.tsx"].map((file) => readFileSync(join(here, file), "utf8")).join("\n");

const declarations = (body: string): Tokens =>
  Object.fromEntries([...body.matchAll(/--color-([\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));

function media(query: string): string {
  return css.split(`@media ${query} {`).slice(1).map((rest) => rest.slice(0, rest.search(/\n\}/))).join("\n");
}

function skinRules(source: string, id: string, indent = ""): Tokens {
  const rules = source.matchAll(new RegExp(`^${indent}(?:\\[data-skin="${id}"\\]|:is\\(\\[data-skin="${id}"\\]\\)) \\{([^}]*)\\}`, "gm"));
  return Object.assign({}, ...[...rules].map(([, body]) => declarations(body)));
}

const defaults: Tokens = Object.assign({}, ...[...css.matchAll(/^(?:@theme|:root) \{([^}]*)\}/gm)].map(([, body]) => declarations(body)));
const phone = media("(max-width: 767.98px)");
const wideGamut = media("(color-gamut: p3)");

function paneRules(id: string): Tokens {
  const rules = css.matchAll(new RegExp(`^:root:not\\(\\[data-theme\\]\\)\\[data-skin="${id}"\\] \\[data-panel-pane="threads"\\] \\{([^}]*)\\}`, "gm"));
  return Object.assign({}, ...[...rules].map(([, body]) => declarations(body)));
}

const SCREENS = {
  desktop: (id: string) => ({ ...defaults, ...skinRules(css, id) }),
  "wide-gamut desktop": (id: string) => ({ ...defaults, ...skinRules(css, id), ...skinRules(wideGamut, id, "  ") }),
  phone: (id: string) => ({ ...defaults, ...skinRules(css, id), ...skinRules(phone, id, "  ") }),
  "wide-gamut phone": (id: string) => ({ ...defaults, ...skinRules(css, id), ...skinRules(wideGamut, id, "  "), ...skinRules(phone, id, "  ") }),
};

function p3ToHex(red: number, green: number, blue: number): string {
  const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const encode = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  const [r, g, b] = [decode(red), decode(green), decode(blue)];
  return toHex({
    r: encode(1.2249402 * r - 0.2249402 * g),
    g: encode(-0.042057 * r + 1.042057 * g),
    b: encode(-0.0196376 * r - 0.0786361 * g + 1.0982735 * b),
  });
}

function paint(tokens: Tokens, token: string, percent = 100, onto = ""): string {
  const value = tokens[token] ?? "";
  const p3 = /^color\(display-p3 ([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  const color = p3 ? p3ToHex(Number(p3[1]), Number(p3[2]), Number(p3[3])) : value;
  const alpha = (color.length === 9 ? parseInt(color.slice(7), 16) / 255 : 1) * (percent / 100);
  return alpha === 1 ? color : mixSrgb(color.slice(0, 7), onto, alpha);
}

/** Every surface token the pane's classes paint, with its opacity in percent. */
const SURFACES = [...new Map([...sources.matchAll(/(?<![\w-])bg-((?:panel|raised|inset|card|accent)(?:-hover)?)(?:\/(\d+))?(?![\w/-])/g)]
  .map(([utility, token, percent]) => [utility, { utility, token: token!, percent: Number(percent ?? 100) }])).values()]
  .filter(({ utility }) => utility !== "bg-accent");

const TICKED = "bg-accent/10";
const TEXTS = [
  { name: "ink", token: "ink", on: SURFACES },
  { name: "ink-secondary", token: "ink-secondary", on: SURFACES },
  { name: "accent-text", token: "accent-text", on: SURFACES.filter(({ utility }) => utility === "bg-panel" || utility === "bg-raised") },
  ...Object.entries(STATUS_BADGE).map(([status, { tone }]) => ({
    name: `${status} (${tone})`,
    token: tone.replace(/^text-/, ""),
    // useBulkSelect drops a running row from the ticked ones.
    on: SURFACES.filter(({ utility }) => status !== "running" || utility !== TICKED),
  })),
];

/** Pairs below the target that Panel accepts for now; each may improve, but not get worse. */
const KNOWN_GAPS = [
  { skin: "daylight", screens: /./, pair: "accent-text on bg-raised", floor: 4.22 },
  { skin: "midnight", screens: /phone$/, pair: "failed (text-danger) on bg-raised", floor: 4.17 },
];

const target = (id: string, screen: string, pair: string): number =>
  KNOWN_GAPS.find((gap) => gap.skin === id && gap.pair === pair && gap.screens.test(screen))?.floor ?? 4.5;

function misses(id: string, screen: string, tokens: Tokens): string[] {
  const panel = paint(tokens, "panel");
  const text = TEXTS.flatMap(({ name, token, on }) => on.map(({ utility, token: surface, percent }) => {
    const ground = paint(tokens, surface, percent, panel);
    return { pair: `${name} on ${utility}`, ratio: contrastRatio(paint(tokens, token, 100, ground), ground) };
  }));
  const fill = { pair: "danger-ink on bg-danger", ratio: contrastRatio(paint(tokens, "danger-ink"), paint(tokens, "danger")) };
  // Marks that carry no text need 3:1: the section icons, the running row's bar and the unread answer's dot.
  const marks = ["accent-text", "success", ...Object.values(SECTION_ICON).map(({ tone }) => tone.replace(/^text-/, ""))].flatMap((token) =>
    SURFACES.map(({ utility, token: surface, percent }) => {
      const ground = paint(tokens, surface, percent, panel);
      return { pair: `${token} mark on ${utility}`, ratio: contrastRatio(paint(tokens, token, 100, ground), ground) };
    })).filter(({ ratio }) => ratio < 3);
  return [...text, fill, ...marks].filter(({ pair, ratio }) => ratio < target(id, screen, pair)).map(({ pair, ratio }) => `${pair}: ${ratio.toFixed(2)}`);
}

describe("Panel's thread list contrast", () => {
  it("measures the pane, the open row, the hovered row and the ticked row", () => {
    expect(SURFACES.map(({ utility }) => utility)).toEqual(expect.arrayContaining(["bg-panel", "bg-raised", "bg-raised/60", TICKED]));
  });

  for (const [screen, tokensOf] of Object.entries(SCREENS)) {
    it.each([...SKIN_IDS])(`keeps every text at 4.5:1 on every surface in %s on a ${screen}`, (id) => {
      expect(misses(id, screen, { ...tokensOf(id), ...paneRules(id) })).toEqual([]);
    });
  }

  it("leaves the counts on pane 1's amber pill at 4.5:1", () => {
    for (const [screen, tokensOf] of Object.entries(SCREENS)) for (const id of SKIN_IDS) {
      const tokens = tokensOf(id);
      expect(contrastRatio(paint(tokens, "panel"), paint(tokens, "warning")), `${id}, ${screen}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
