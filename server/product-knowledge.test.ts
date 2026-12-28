import { describe, expect, it } from "vitest";
import { findAppFeatures } from "../shared/app-feature-search.ts";
import { APP_FEATURES } from "../shared/app-features.ts";
import { formatProductFeature, readProductKnowledge } from "./product-knowledge.ts";

const reader = { tools: new Set(["seira_read"]), reader: true, phone: false, workspace: false };

describe("product knowledge", () => {
  it("offers only resolvable feature and help addresses without navigation paths", () => {
    for (const index of ["seira://features", "help://topics"]) {
      const text = readProductKnowledge(index, reader)!;
      expect(text).toContain(index.startsWith("help:") ? "help://workflows" : "seira://workflows");
      for (const [, uri] of text.matchAll(/^(\S+:\/\/\S+) — /gm)) {
        const entry = readProductKnowledge(uri, reader);
        expect(entry, uri).toBeDefined();
        expect(entry, uri).not.toMatch(/→|show_place|app_settings|coordinate_bots|set_theme|show_theme/);
      }
    }
    const index = readProductKnowledge("seira://features", reader)!;
    for (const feature of APP_FEATURES) expect(index).toContain(`seira://${feature.id} — ${feature.name}`);
  });

  it("never treats arbitrary paths, inherited keys or unregistered topics as help", () => {
    for (const uri of [
      "help://__proto__", "seira://constructor", "help://app", "seira://missing", "help://../config.json",
      "help://%2e%2e/settings", "help://settings#keys", "seira://skills/", "seira://skills?bot=other",
      "file:///config.json", "settings://keys", "https://example.com", "skill://settings", "seira://workflows\n",
    ]) expect(readProductKnowledge(uri, reader), uri).toBeUndefined();
  });

  it("keeps product support separate from the current bot's tools and the viewer's destinations", () => {
    const context = { ...reader, tools: new Set(["app_settings", "coordinate_bots", "seira_read"]) };
    const a2a = readProductKnowledge("seira://a2a-agents", context)!;
    expect(a2a).toContain("(tools: coordinate_bots)");
    expect(a2a).toContain("app_settings action=places");
    expect(a2a).not.toContain("Linked agents");
    expect(readProductKnowledge("seira://a2a-agents", reader)).toContain("(tools: none available)");
    expect(readProductKnowledge("help://workflows", reader)).toContain("webhook or app event");
    const feature = findAppFeatures("workflow")[0]!;
    expect(formatProductFeature(feature, context)).not.toContain(feature.place);
    expect(formatProductFeature(feature, context, "Viewer route")).toContain("Workflows — Viewer route:");
  });

  it("does not infer presence or authorization from a USB tool offer", () => {
    const unavailable = readProductKnowledge("seira://android-usb", reader)!;
    expect(unavailable).toContain("USB phone tools: unavailable");
    expect(unavailable).toContain("authorization: unknown");
    expect(unavailable).not.toContain("status tool");
    const available = readProductKnowledge("help://android-usb", { ...reader, phone: true })!;
    expect(available).toContain("USB phone tools: available");
    expect(available).toContain("authorization: unknown");
    expect(available).toContain("only the phone status tool");
    expect(available).not.toMatch(/wakeup|open_app|read_screen/);
  });

  it("does not confuse skill reading with workspace or authoring support", () => {
    const skills = readProductKnowledge("seira://skills", reader)!;
    expect(skills).toContain("(tools: seira_read)");
    expect(skills).toContain("Workspace file support: unavailable");
    expect(readProductKnowledge("help://skills", { ...reader, workspace: true })).toContain("Workspace file support: available");
  });
});
