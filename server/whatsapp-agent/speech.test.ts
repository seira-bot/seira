import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.ts";
import { voiceNoteTranscriber, type SpeechProviders } from "./speech.ts";

const audio = Buffer.from("ogg");
const cfg = (tts?: { fishKey?: string; key?: string }) => (() => ({ tts }) as unknown as AppConfig);

function providers(overrides: Partial<SpeechProviders> = {}): SpeechProviders {
  return {
    fish: vi.fn(async () => " hello "),
    elevenlabs: vi.fn(async () => "eleven text"),
    voiceCredential: vi.fn(() => null),
    ...overrides,
  };
}

describe("voiceNoteTranscriber", () => {
  it("uses the Fish key first", async () => {
    const p = providers();
    const run = voiceNoteTranscriber(cfg({ fishKey: "test-key-1234", key: "own" }), p)!;
    expect(await run(audio, "audio/ogg")).toBe("hello");
    expect(p.fish).toHaveBeenCalledWith(audio, "audio/ogg", "test-key-1234");
    expect(p.elevenlabs).not.toHaveBeenCalled();
  });

  it("uses the person's own ElevenLabs key", async () => {
    const p = providers({ voiceCredential: vi.fn(() => ({ token: "test-key-5678", api: "https://api.example", included: false })) });
    const run = voiceNoteTranscriber(cfg({ key: "own" }), p)!;
    expect(await run(audio, "audio/ogg")).toBe("eleven text");
    expect(p.elevenlabs).toHaveBeenCalledWith(audio, "audio/ogg", "test-key-5678", "https://api.example");
  });

  it("returns null without a provider or with only the included voice", () => {
    expect(voiceNoteTranscriber(cfg(), providers())).toBeNull();
    const included = providers({ voiceCredential: vi.fn(() => ({ token: "t", api: "https://api.example", included: true })) });
    expect(voiceNoteTranscriber(cfg(), included)).toBeNull();
  });

  it("returns null instead of throwing when the provider fails", async () => {
    const p = providers({ fish: vi.fn(async () => { throw new Error("down"); }) });
    const run = voiceNoteTranscriber(cfg({ fishKey: "test-key-1234" }), p)!;
    expect(await run(audio, "audio/ogg")).toBeNull();
  });
});
