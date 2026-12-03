import { describe, expect, it } from "vitest";
import { ownerServicesForClient } from "./config-client-view.ts";

const status = {
  openaiCompat: { configured: true, url: "http://192.0.2.10:11434/v1" },
  decider: { provider: "custom", model: "secret-decider-model", baseUrl: "https://decider.example.invalid/v1", configured: true },
  helpers: { own: { jev: false }, workersAiAccountId: "0000000000000000000000000000abcd" },
  tts: { provider: "chatterbox", configured: true, baseUrl: "http://192.0.2.20:8004", model: "secret-tts-model", voice: "v1" },
  imageGen: {
    provider: "custom", configured: true, model: "secret-image-model", customUrl: "https://images.example.invalid/v1", customModel: "secret-image-model",
    primary: { provider: "custom", model: "secret-image-model", configured: true },
    fallback: { provider: "openai", model: "gpt-image", configured: true },
  },
  computerName: "Fixture box",
};
const dummies = ["192.0.2.10", "192.0.2.20", "example.invalid", "secret-decider-model", "secret-tts-model", "secret-image-model", "0000000000000000000000000000abcd"];

describe("ownerServicesForClient", () => {
  it("hides owner endpoints, custom model names and the account id", () => {
    const text = JSON.stringify(ownerServicesForClient(status));
    for (const dummy of dummies) expect(text).not.toContain(dummy);
  });

  it("keeps provider names and configured flags", () => {
    const view = ownerServicesForClient(status);
    expect(view.openaiCompat).toEqual({ configured: true, url: "" });
    expect(view.decider).toMatchObject({ provider: "custom", configured: true });
    expect(view.tts).toMatchObject({ provider: "chatterbox", configured: true, voice: "v1" });
    expect(view.imageGen).toMatchObject({ provider: "custom", configured: true, primary: { provider: "custom", configured: true }, fallback: { provider: "openai", model: "gpt-image" } });
  });

  it("leaves the owner status unchanged", () => {
    ownerServicesForClient(status);
    expect(status.openaiCompat.url).toBe("http://192.0.2.10:11434/v1");
    expect(status.helpers.workersAiAccountId).toBe("0000000000000000000000000000abcd");
  });

  it("handles a missing fallback slot", () => {
    const view = ownerServicesForClient({ ...status, imageGen: { ...status.imageGen, fallback: null } });
    expect(view.imageGen.fallback).toBeNull();
  });

  it("keeps the model of an OpenRouter decider and of a Gemini speech voice", () => {
    const view = ownerServicesForClient({
      ...status,
      decider: { provider: "openrouter", model: "vendor/small-model", baseUrl: "https://decider.example.invalid/v1", configured: true },
      tts: { ...status.tts, provider: "gemini", model: "gemini-speech-model" },
    });
    expect(view.decider).toEqual({ provider: "openrouter", model: "vendor/small-model", configured: true });
    expect(view.tts).toMatchObject({ provider: "gemini", model: "gemini-speech-model", baseUrl: "" });
  });

  it("hides a custom fallback model beside a non-custom primary slot", () => {
    const view = ownerServicesForClient({
      ...status,
      imageGen: {
        ...status.imageGen, provider: "openai", model: "gpt-image",
        primary: { provider: "openai", model: "gpt-image", configured: true },
        fallback: { provider: "custom", model: "secret-image-model", configured: true },
      },
    });
    expect(view.imageGen.primary.model).toBe("gpt-image");
    expect(view.imageGen.fallback).toMatchObject({ provider: "custom", model: "" });
  });
});
