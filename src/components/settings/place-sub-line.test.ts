import { describe, expect, it } from "vitest";

import { serverSubLine } from "./SettingsNav";

describe("the server line in the Settings nav", () => {
  it("shows the version that the server runs after its status", () => {
    expect(serverSubLine("Running", "0.1.194", "0.1.194")).toBe("Running · 0.1.194");
    expect(serverSubLine("Always on", "0.1.198", "0.1.198")).toBe("Always on · 0.1.198");
  });

  it("shows the version of a server that is newer than this app", () => {
    expect(serverSubLine("Running", "0.1.200", "0.1.198")).toBe("Running · 0.1.200");
  });

  it("says that a server is older than this app", () => {
    expect(serverSubLine("Running", "0.1.194", "0.1.198")).toBe("0.1.194 · Older than this app");
    expect(serverSubLine("Always on", "0.1.99", "0.1.198")).toBe("0.1.99 · Older than this app");
  });

  it("compares the numbers of a version, not its text", () => {
    expect(serverSubLine("Running", "0.1.9", "0.1.10")).toBe("0.1.9 · Older than this app");
    expect(serverSubLine("Running", "0.1.10", "0.1.9")).toBe("Running · 0.1.10");
  });

  it("shows only the status when the version of the server is not known", () => {
    expect(serverSubLine("Running", "dev", "0.1.198")).toBe("Running");
    expect(serverSubLine("Always on", "", "0.1.198")).toBe("Always on");
  });

  it("does not say older when this app has no version to compare", () => {
    expect(serverSubLine("Running", "0.1.194", "dev")).toBe("Running · 0.1.194");
  });
});
