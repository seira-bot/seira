import { describe, expect, it } from "vitest";
import { WHATSAPP_AGENT_DEFAULT_URL, whatsappAgentBaseUrl, whatsappAgentPreviewEnabled } from "./config.ts";

describe("whatsappAgentPreviewEnabled", () => {
  it("is on only for the value 1", () => {
    expect(whatsappAgentPreviewEnabled({ SEIRA_WHATSAPP_AGENT_PREVIEW: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
      expect(whatsappAgentPreviewEnabled({ SEIRA_WHATSAPP_AGENT_PREVIEW: value }), String(value)).toBe(false);
    }
  });
});

describe("whatsappAgentBaseUrl", () => {
  const url = (value: string | undefined) => whatsappAgentBaseUrl({ SEIRA_WHATSAPP_AGENT_URL: value });

  it("defaults when unset or empty", () => {
    expect(url(undefined)).toBe(WHATSAPP_AGENT_DEFAULT_URL);
    expect(url("  ")).toBe(WHATSAPP_AGENT_DEFAULT_URL);
  });

  it("accepts https and drops the trailing slash", () => {
    expect(url("https://example.test/agent/v1/")).toBe("https://example.test/agent/v1");
    expect(url("https://example.test")).toBe("https://example.test");
  });

  it.each([
    "http://127.0.0.1:4010/agent/v1",
    "http://127.5.6.7:8080/x",
    "http://localhost:4010/agent/v1",
    "http://[::1]:4010/agent/v1",
  ])("accepts http on loopback: %s", (value) => {
    expect(url(value)).toBe(value);
  });

  it.each([
    "http://example.test/agent/v1",
    "http://10.0.0.5/agent/v1",
    "http://127.0.0.1.example.test/agent/v1",
    "http://localhost.example.test/",
    "ftp://127.0.0.1/",
    "https://user:pass@example.test/",
    "not a url",
  ])("falls back for %s", (value) => {
    expect(url(value)).toBe(WHATSAPP_AGENT_DEFAULT_URL);
  });
});
