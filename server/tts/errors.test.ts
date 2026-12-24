import { describe, expect, it } from "vitest";
import { ERROR_CODE_BY_FAILURE, errorCodeParts } from "../../shared/error-codes.ts";
import { OPENAI_VOICE_ERRORS, type OpenAiVoiceErrorCode } from "../../shared/openai-voice.ts";
import { explainErrorCode } from "../error-docs.ts";
import { voiceFailure, voiceNoteFailure } from "./errors.ts";
import { NoVoiceConfigured } from "./index.ts";
import { OpenAiVoiceError } from "./openai.ts";

describe("speech failure responses", () => {
  it.each(["key", "auth", "rateLimit", "timeout"] as const)("maps OpenAI %s consistently for readout and voice notes", (code) => {
    const error = new OpenAiVoiceError(code);
    const expected = { status: code === "key" ? 409 : 502, body: { error: error.message, errorKey: error.errorKey, errorCode: error.errorCode } };
    expect(voiceFailure(error)).toEqual(expected);
    expect(voiceNoteFailure(error)).toEqual({ ...expected, body: { ...expected.body, error: `${error.message} (${error.errorCode})` } });
  });
  it("gives every OpenAI voice failure a VOICE code of its own, and the table names no other kind", () => {
    const kinds = Object.keys(OPENAI_VOICE_ERRORS) as OpenAiVoiceErrorCode[];
    const codes = kinds.map((kind) => new OpenAiVoiceError(kind).errorCode);
    expect(new Set(codes).size).toBe(kinds.length);
    expect(Object.keys(ERROR_CODE_BY_FAILURE).filter((key) => key.startsWith("voice.")).sort()).toEqual(kinds.map((kind) => `voice.${kind}`).sort());
    for (const code of codes) {
      expect(errorCodeParts(code)?.area, code).toBe("VOICE");
      expect(explainErrorCode(code)?.text, code).toBeTruthy();
    }
  });
  it("preserves existing missing-voice and legacy voice-note status handling", () => {
    expect(voiceNoteFailure(new NoVoiceConfigured("voice"))?.status).toBe(409);
    const error = Object.assign(new Error("voice note refused"), { status: 422 });
    expect(voiceNoteFailure(error)).toEqual({ status: 422, body: { error: error.message } });
    expect(voiceFailure(error)).toBeUndefined();
    expect(voiceNoteFailure(new Error("unexpected"))).toBeUndefined();
  });
});
