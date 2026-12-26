import { describe, expect, it } from "vitest";

import { placeListsPeople } from "./people-list.ts";

describe("where a list of people exists", () => {
  it("is on a shared computer's own page and on a server, never on a Cloud", () => {
    expect(placeListsPeople({ here: true, sharing: true, cloud: false })).toBe(true);
    expect(placeListsPeople({ here: true, sharing: false, cloud: false })).toBe(false);
    expect(placeListsPeople({ here: true, cloud: false })).toBe(false);
    expect(placeListsPeople({ here: false, cloud: false })).toBe(true);
    expect(placeListsPeople({ here: false, sharing: true, cloud: true })).toBe(false);
  });
});
