import { describe, expect, it } from "vitest";

import { CODEX_NAMESPACE_REFUSED_NOTE, withNamespaceRefusalNote } from "./codex-namespace-refusal.ts";

describe("withNamespaceRefusalNote", () => {
  it("adds the diagnostic when a failed command shows a refused namespace", () => {
    const out = withNamespaceRefusalNote("bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n", 1);
    expect(out).toContain("bwrap: No permissions to create new namespace");
    expect(out).toContain(CODEX_NAMESPACE_REFUSED_NOTE);
  });

  it("matches the other refusal shapes", () => {
    for (const line of ["unshare failed: Operation not permitted", "unshare: Operation not permitted", "bwrap: Creating new namespace failed: Operation not permitted", "bwrap: setting up uid map: Permission denied", "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted"]) {
      expect(withNamespaceRefusalNote(line, 1)).toContain(CODEX_NAMESPACE_REFUSED_NOTE);
    }
  });

  it("puts the note first, so a long output cannot push it out of the preview", () => {
    const out = withNamespaceRefusalNote(`bwrap: No permissions to create new namespace\n${"x".repeat(10_000)}`, 1) as string;
    expect(out.startsWith(CODEX_NAMESPACE_REFUSED_NOTE)).toBe(true);
    expect(out.endsWith("x")).toBe(true);
  });

  it("stays fast on a long whitespace run that is not at the end", () => {
    const started = Date.now();
    const out = withNamespaceRefusalNote(`bwrap: No permissions to create new namespace\n${" ".repeat(200_000)}x`, 1) as string;
    expect(Date.now() - started).toBeLessThan(500);
    expect(out).toContain(CODEX_NAMESPACE_REFUSED_NOTE);
  });

  it("leaves a successful command, other failures and non-text output unchanged", () => {
    expect(withNamespaceRefusalNote("bwrap: No permissions to create new namespace", 0)).toBe("bwrap: No permissions to create new namespace");
    expect(withNamespaceRefusalNote("bwrap: No permissions to create new namespace", undefined)).toBe("bwrap: No permissions to create new namespace");
    expect(withNamespaceRefusalNote("ls: cannot access x: No such file", 2)).toBe("ls: cannot access x: No such file");
    expect(withNamespaceRefusalNote(undefined, 1)).toBeUndefined();
  });
});
