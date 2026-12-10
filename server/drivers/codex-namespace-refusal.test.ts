import { describe, expect, it } from "vitest";

import { CODEX_NAMESPACE_REFUSED_NOTE, withNamespaceRefusalNote } from "./codex-namespace-refusal.ts";

describe("withNamespaceRefusalNote", () => {
  it("adds the diagnostic when a failed command shows a refused namespace", () => {
    const out = withNamespaceRefusalNote("bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n", 1);
    expect(out).toContain("bwrap: No permissions to create new namespace");
    expect(out).toContain(CODEX_NAMESPACE_REFUSED_NOTE);
  });

  it("matches the other refusal shapes", () => {
    for (const line of ["bwrap: Creating new namespace failed: Operation not permitted", "bwrap: setting up uid map: Permission denied", "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted"]) {
      expect(withNamespaceRefusalNote(line, 1)).toContain(CODEX_NAMESPACE_REFUSED_NOTE);
    }
  });

  it("leaves a successful command, other failures and non-text output unchanged", () => {
    expect(withNamespaceRefusalNote("bwrap: No permissions to create new namespace", 0)).toBe("bwrap: No permissions to create new namespace");
    expect(withNamespaceRefusalNote("bwrap: No permissions to create new namespace", undefined)).toBe("bwrap: No permissions to create new namespace");
    expect(withNamespaceRefusalNote("ls: cannot access x: No such file", 2)).toBe("ls: cannot access x: No such file");
    expect(withNamespaceRefusalNote(undefined, 1)).toBeUndefined();
  });
});
