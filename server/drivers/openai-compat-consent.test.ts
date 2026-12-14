import { afterEach, describe, expect, it, vi } from "vitest";
import * as consent from "../model-consent.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Mac App Store provider consent during model refresh", () => {
  it.each([
    { url: "http://127.0.0.1:1234/v1", catalog: "lmstudio", first: "/api/v1/models", response: () => new Response(null, { status: 404 }) },
    { url: "http://127.0.0.1:11129/v1", catalog: undefined, first: "/api/version", response: () => Response.json({ version: "1.0" }) },
    { url: "https://openrouter.ai/api/v1", catalog: undefined, first: "/api/v1/models", response: () => Response.json({ data: [{ id: "fixture:free" }] }) },
  ])("stops after revocation during $first on $url", async ({ url, catalog, first, response }) => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    const granted = vi.spyOn(consent, "modelConsentGranted").mockReturnValue(false);
    let complete!: (result: Response) => void;
    const waiting = new Promise<Response>(resolve => { complete = resolve; });
    const request = vi.fn<typeof fetch>().mockImplementationOnce(() => waiting).mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", request);
    const instance = await OpenAICompatDriver.create({
      instanceId: "fixture", displayName: "Fixture", enabled: true, environment: {},
      config: OpenAICompatDriver.decodeConfig({ url, catalog, key: "fixture" }),
    });
    try {
      expect(request).not.toHaveBeenCalled();
      granted.mockReturnValue(true);
      const refresh = instance.refreshModels!();
      expect(request).toHaveBeenCalledTimes(1);
      expect(new URL(String(request.mock.calls[0]![0])).pathname).toBe(first);
      granted.mockReturnValue(false);
      complete(response());
      await refresh;
      expect(request).toHaveBeenCalledTimes(1);
      expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: consent.MODEL_CONSENT_REQUIRED });
    } finally {
      await instance.dispose();
    }
  });

  it("does not request the next llama.cpp model after consent ends during a properties request", async () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    const granted = vi.spyOn(consent, "modelConsentGranted").mockReturnValue(false);
    let complete!: (result: Response) => void;
    const waiting = new Promise<Response>(resolve => { complete = resolve; });
    let started!: () => void;
    const firstProps = new Promise<void>(resolve => { started = resolve; });
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: URL | string) => {
      const url = new URL(input);
      seen.push(url.pathname + (url.searchParams.has("model") ? "?model=" + url.searchParams.get("model") : ""));
      if (url.pathname === "/v1/models") return Response.json({ data: [
        { id: "one", owned_by: "llamacpp" }, { id: "two", owned_by: "llamacpp" },
      ] });
      started();
      return waiting;
    }));
    const instance = await OpenAICompatDriver.create({
      instanceId: "fixture", displayName: "Fixture", enabled: true, environment: {},
      config: OpenAICompatDriver.decodeConfig({ url: "https://models.example.test/v1", key: "fixture" }),
    });
    try {
      granted.mockReturnValue(true);
      const refresh = instance.refreshModels!();
      await firstProps;
      granted.mockReturnValue(false);
      complete(Response.json({ default_generation_settings: { n_ctx: 8192 } }));
      await refresh;
      expect(seen).toEqual(["/v1/models", "/props?model=one"]);
      expect(instance.models.options.some(option => option.id === "one")).toBe(false);
    } finally {
      await instance.dispose();
    }
  });
});
