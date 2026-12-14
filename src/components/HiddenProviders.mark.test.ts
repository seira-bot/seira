// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import openai from "@/assets/settings/openai.svg";
import ollama from "@/assets/settings/ollama.png";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { instances: [] }, refreshInstances: vi.fn() }),
}));

const { HiddenProviderRows } = await import("./HiddenProviders");

describe("a hidden provider's mark", () => {
  it.each([
    ["openai", openai],
    ["ollama", ollama],
  ] as const)("uses the official %s asset for a hidden preset", (preset, asset) => {
    const html = renderToStaticMarkup(createElement(HiddenProviderRows, {
      hidden: [{ instanceId: preset, driverKind: "openai-compat", displayName: preset, icon: { kind: "preset", preset } }],
    }));
    const template = document.createElement("template");
    template.innerHTML = html;
    const mark = template.content.querySelector(`img[data-brand-mark="${preset}"]`);
    expect(mark?.getAttribute("src")).toBe(asset);
    expect(html).not.toContain("lucide-server");
  });

  it("falls back to the engine's own mark when the server sends none", () => {
    const html = renderToStaticMarkup(createElement(HiddenProviderRows, { hidden: [{ instanceId: "compat", driverKind: "openai-compat", displayName: "Server" }] }));
    expect(html).toContain("lucide-server");
  });
});
