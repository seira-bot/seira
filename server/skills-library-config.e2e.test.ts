import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-seira.ts";

describe("skills library config visibility", () => {
  it("returns the saved opt-in flag to the actual settings client", async () => {
    const fixture = await launchVerificationServer();
    const api = async (method: string, body?: unknown) => {
      const response = await fetch(`${fixture.info.url}/api/config`, {
        method,
        headers: { "content-type": "application/json", origin: fixture.info.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as { features: { skillsLibrary?: boolean; shareLearnedSkills?: string } } };
    };
    try {
      expect((await api("GET")).body.features.skillsLibrary).toBe(false);
      const saved = await api("PATCH", { features: { skillsLibrary: true } });
      expect(saved.status).toBe(200);
      expect(saved.body.features.skillsLibrary).toBe(true);
      expect((await api("GET")).body.features.skillsLibrary).toBe(true);
      expect((await api("PATCH", { features: { skillsLibrary: false } })).body.features.skillsLibrary).toBe(false);
      for (const skillsLibrary of [false, true]) {
        for (const mode of [null, "off", "ask", "auto"]) {
          const patch = await api("PATCH", { features: { skillsLibrary, shareLearnedSkills: mode } });
          expect(patch.status).toBe(200);
          expect(patch.body.features.shareLearnedSkills).toBe(skillsLibrary ? mode ?? "ask" : "off");
          const stored = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).features;
          if (mode === null) expect(stored).not.toHaveProperty("shareLearnedSkills");
          else expect(stored.shareLearnedSkills).toBe(mode);
        }
      }
      expect((await api("PUT", { features: { shareLearnedSkills: null }, expectedFeatures: { shareLearnedSkills: "ask" } })).status).toBe(409);
      expect((await api("GET")).body.features.shareLearnedSkills).toBe("auto");
      expect((await api("PATCH", { features: { skillsLibrary: null } })).status).toBe(400);
    } finally {
      await fixture.close();
    }
  });
});
