import { expect, it } from "vitest";

import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { blockedPath } from "./change-paths.ts";
import { ENGINE_PLACES } from "./engine-places.ts";

it("says of every built-in engine where it looks in a project, so that a new one is not missed", () => {
  expect(Object.keys(ENGINE_PLACES).sort()).toEqual(BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind).sort());
});

it.each(Object.entries(ENGINE_PLACES).flatMap(([kind, places]) => places.map((place) => [kind, place])))("never brings in what %s takes from %s", (_kind, place) => {
  for (const path of [place!, `${place}/x.json`, `api/${place!.toUpperCase()}`]) expect(blockedPath(path), path).toBe(place === ".github" ? "git" : "engine");
});

it.each([".factory/mcp.json", ".factory/hooks.json", ".kiro/settings/mcp.json", ".kiro/hooks/x.json", ".vibe/config.toml", ".devin/hooks.v1.json", ".omp/mcp.json", ".hermes/plugins/x.py", ".dsh/skills/a/SKILL.md", ".commandcode/mods/x.ts"])("never brings in %s", (path) => {
  expect(blockedPath(path)).toBe("engine");
});
