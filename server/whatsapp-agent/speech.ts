import type { AppConfig } from "../config.ts";
import { voiceCredential } from "../included-services.ts";
import * as elevenlabs from "../tts/elevenlabs.ts";
import * as fish from "../tts/fish.ts";

export interface SpeechProviders {
  fish: (audio: Buffer, mime: string, key: string) => Promise<string>;
  elevenlabs: (audio: Buffer, mime: string, key: string, api: string) => Promise<string>;
  voiceCredential: typeof voiceCredential;
}

const defaultProviders: SpeechProviders = {
  fish: (audio, mime, key) => fish.transcribe(audio, mime, key),
  elevenlabs: (audio, mime, key, api) => elevenlabs.transcribe(audio, mime, key, api),
  voiceCredential,
};

/** DeepSeek is skipped: it hears WAV only, and a WhatsApp voice note is ogg opus. The plan's included voice is never used. */
export function voiceNoteTranscriber(
  config: () => AppConfig,
  providers: SpeechProviders = defaultProviders,
): ((audio: Buffer, mime: string) => Promise<string | null>) | null {
  const cfg = config();
  const fishKey = cfg.tts?.fishKey?.trim();
  if (fishKey) {
    return async (audio, mime) => {
      try {
        return (await providers.fish(audio, mime, fishKey)).trim() || null;
      } catch {
        return null;
      }
    };
  }
  const own = providers.voiceCredential(cfg.tts?.key);
  if (!own || own.included) return null;
  return async (audio, mime) => {
    try {
      return (await providers.elevenlabs(audio, mime, own.token, own.api)).trim() || null;
    } catch {
      return null;
    }
  };
}
