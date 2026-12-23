import { describe, expect, it, vi } from "vitest";

import manifestFile from "./release-manifest.json" with { type: "json" };
import { NO_WHATSAPP_RELEASE, parseWhatsAppRelease, WHATSAPP_RELEASE_PREFIX, whatsappReleaseSchema } from "./release.ts";

const sha256 = "a".repeat(64);
const url = `${WHATSAPP_RELEASE_PREFIX}wa-1.2.0/seira-wa-linux-x64`;
const good = { format: 1, version: "1.2.0", builds: { "linux-x64": { url, sha256, bytes: 10 } }, previous: { "linux-x64": [{ version: "1.1.0", sha256 }] } };
const accepts = (value: unknown) => whatsappReleaseSchema.safeParse(value).success;
const withBuild = (change: Record<string, unknown>) => ({ ...good, builds: { "linux-x64": { ...good.builds["linux-x64"], ...change } } });

describe("the pinned WhatsApp builds", () => {
  it("ships a manifest that follows the format", () => {
    expect(accepts(manifestFile)).toBe(true);
    expect(accepts(good)).toBe(true);
    expect(accepts(NO_WHATSAPP_RELEASE)).toBe(true);
  });

  it("takes only a file of a Seira release, over HTTPS", () => {
    for (const bad of [
      url.replace("https:", "http:"),
      url.replace("github.com", "github.com.example.com"),
      url.replace("github.com", "user@github.com"),
      url.replace("seira-bot/seira", "someone/seira"),
      `${WHATSAPP_RELEASE_PREFIX}../../../../someone/else/releases/download/x/y`,
      `${url}?next=1`,
      `${url}#x`,
      "file:///tmp/seira-wa",
    ]) expect(accepts(withBuild({ url: bad })), bad).toBe(false);
  });

  it("takes only a full hash, a real size, a known system and a version that is safe as a folder name", () => {
    for (const bad of ["", "A".repeat(64), "a".repeat(63)]) expect(accepts(withBuild({ sha256: bad })), bad).toBe(false);
    for (const bad of [0, -1, 1.5, 1e12]) expect(accepts(withBuild({ bytes: bad })), String(bad)).toBe(false);
    expect(accepts({ ...good, builds: { "freebsd-x64": good.builds["linux-x64"] } })).toBe(false);
    for (const bad of ["..", "../1", "1/2", "1\\2", ".part-1", ""]) expect(accepts({ ...good, version: bad }), bad).toBe(false);
    expect(accepts({ ...good, previous: { "linux-x64": [{ version: "../1", sha256 }] } })).toBe(false);
  });

  it("wants a version with builds, and each version once", () => {
    expect(accepts({ ...good, version: null })).toBe(false);
    expect(accepts({ ...good, builds: {} })).toBe(false);
    expect(accepts({ ...good, previous: { "linux-x64": [{ version: "1.2.0", sha256 }] } })).toBe(false);
  });

  it("pins nothing when the manifest is not valid", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseWhatsAppRelease({ ...good, format: 2 })).toEqual(NO_WHATSAPP_RELEASE);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
