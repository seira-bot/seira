import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { flatten } from "./geometry.ts";
import { BRAND_BODY_IDS, CARVED_BODIES, CARVED_BODY_IDS } from "../../shared/carved-bodies.ts";
import { MASCOT_BODY_IDS } from "../../shared/mascot-bodies.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const CATALOG = new URL("../../packages/phone-protocol/src/carved-bodies.ts", import.meta.url);
const read = (file) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

/** Even-odd point-in-path over the flattened outline. */
function inside(d, x, y) {
  let hit = false;
  for (const line of flatten(d)) {
    for (let i = 0, j = line.length - 1; i < line.length; j = i++) {
      const [xi, yi] = line[i];
      const [xj, yj] = line[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
  }
  return hit;
}

describe("carved catalog", () => {
  it("matches a fresh run of the generator", () => {
    // The fresh run goes to a temp file, never over the tracked catalog: other test files in
    // the same run import it, and a rewrite in place shows them an empty module.
    const dir = mkdtempSync(join(tmpdir(), "carved-bodies-"));
    try {
      const fresh = join(dir, "carved-bodies.ts");
      try {
        execFileSync(process.execPath, ["--experimental-strip-types", "scripts/gen-carved-bodies.ts", "--ts", fresh], { cwd: root, stdio: "pipe" });
      } catch (err) {
        throw new Error(`\`pnpm gen:carved\` failed: ${err.stderr?.toString() ?? err.message}`);
      }
      expect(read(fresh) === read(CATALOG), "packages/phone-protocol/src/carved-bodies.ts was hand-edited or the generator is non-deterministic").toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("uses ids that never collide with each other or the gradient catalog", () => {
    expect(CARVED_BODY_IDS).toEqual([...BRAND_BODY_IDS]);
    expect(new Set(CARVED_BODY_IDS).size).toBe(CARVED_BODY_IDS.length);
    for (const id of CARVED_BODY_IDS) {
      expect(MASCOT_BODY_IDS).not.toContain(id);
      expect(CARVED_BODIES[id].id).toBe(id);
    }
  });

  it("emits cubic-only path data the phone parsers can read", () => {
    for (const id of CARVED_BODY_IDS) {
      const body = CARVED_BODIES[id];
      for (const d of [body.clip, ...body.parts.map((part) => part.d)]) {
        expect(d.length, `${id} has an empty path`).toBeGreaterThan(0);
        expect(d, `${id} uses a command other than M, C or Z`).toMatch(/^[MCZ\d\s.-]+$/);
      }
    }
  });

  it("keeps every point inside the viewBox, curve handles included, as the phones' path bounds check", () => {
    for (const id of CARVED_BODY_IDS) {
      const body = CARVED_BODIES[id];
      for (const d of [body.clip, ...body.parts.map((part) => part.d)]) {
        for (const n of d.match(/-?\d+(?:\.\d+)?/g).map(Number)) {
          expect(n, id).toBeGreaterThanOrEqual(-14);
          expect(n, id).toBeLessThanOrEqual(254);
        }
      }
    }
  });

  it("rests both eyes inside the face, and any smile on a light part of the drawing", () => {
    for (const id of CARVED_BODY_IDS) {
      const { clip, eyes, parts } = CARVED_BODIES[id];
      expect(inside(clip, eyes.cx - eyes.dx, eyes.cy), `${id} left eye`).toBe(true);
      expect(inside(clip, eyes.cx + eyes.dx, eyes.cy), `${id} right eye`).toBe(true);
      if (!eyes.mouth) continue;
      const my = eyes.mouthY ?? eyes.cy + eyes.h * 0.5 + eyes.dx * 0.42;
      const onBody = parts.some((part) => part.fill !== eyes.mouthInk && inside(part.d, eyes.cx, my));
      expect(onBody, `${id} smile`).toBe(true);
    }
  });
});
