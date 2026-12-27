import { describe, expect, it } from "vitest";

import { parseStoredConfig } from "../config.ts";
import { googleAppEnabled } from "./flag.ts";

describe("googleAppEnabled", () => {
  it("is off until the config says true", () => {
    expect(googleAppEnabled({})).toBe(false);
    expect(googleAppEnabled({ features: {} })).toBe(false);
    expect(googleAppEnabled({ features: { googleApp: false } })).toBe(false);
    expect(googleAppEnabled({ features: { googleApp: true } })).toBe(true);
  });

  it("keeps the switch a stored config sets", () => {
    expect(googleAppEnabled(parseStoredConfig({ features: { googleApp: true } }))).toBe(true);
  });
});
