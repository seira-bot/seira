import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserEngineStatus, installAgentBrowserBinary, resolveAgentBrowserBinary } from "./browser-engine.ts";
import { chromeForTestingPin, installChromeForTesting } from "./browser/chrome/install.ts";
import { builtInBrowserEnabled, customMcpServers, instanceConfigs, ownerLendingEnabled, sharedComputersEnabled } from "./config.ts";
import { sharedOpenRouterKey } from "./decider/accounts.ts";
import { antigravityManagedInstallAvailable, installAntigravityRuntime } from "./drivers/antigravity-runtime.ts";
import { installNpmEngine, serverInstallFor } from "./engine-install.ts";
import { installStandaloneEngine } from "./engine-standalone.ts";
import { augmentedPath, findCliCandidates } from "./env-path.ts";
import { freeEngineInstallEnabled } from "./free-engine.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { generateImageWith, imageGenerationReady } from "./image-generation.ts";
import { lanUrl, listenHost } from "./lan-address.ts";
import { liveCallKey } from "./live-settings.ts";
import { STORE_INSTALL_REFUSAL, STORE_SERVICE_REFUSAL } from "./mac-app-store.ts";
import { speechSource } from "./meetings/speech.ts";
import { modelConsentGranted, safeModelUrl } from "./model-consent.ts";
import { execCli, spawnCli } from "./procs.ts";
import { desktopShared } from "./share-computer.ts";
import { STANDALONE_RELEASES } from "./standalone-releases.ts";
import { speak, voiceReady } from "./tts/index.ts";

afterEach(() => vi.unstubAllEnvs());

describe("Mac App Store desktop", () => {
  it("keeps the direct desktop fleet and its browser outside the Store", () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "0");
    expect(instanceConfigs({})).toHaveProperty("codex");
    expect(builtInBrowserEnabled({})).toBe(true);
    expect(freeEngineInstallEnabled({ SEIRA_FREE_ENGINE: "1" })).toBe(true);
    expect(modelConsentGranted("openai", "https://api.openai.com/v1")).toBe(true);
  });

  it("excludes credentials, query strings and fragments from provider consent", () => {
    expect(safeModelUrl("https://models.example.com/v1/")).toBe("https://models.example.com/v1");
    for (const url of ["https://user:pass@models.example.com", "https://models.example.com?key=private", "https://models.example.com/#token", "file:///models"]) {
      expect(safeModelUrl(url)).toBeUndefined();
    }
  });

  it("requires HTTPS for providers outside the Mac", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const url = "http://" + host + ":8080/v1";
      expect(safeModelUrl(url)).toBe(url);
    }
    expect(safeModelUrl("http://models.example.com/v1")).toBeUndefined();
    expect(safeModelUrl("http://localhost.example.com/v1")).toBeUndefined();
  });

  it("keeps chat keys out of other services", async () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    const cfg = { openai: { key: "fixture" }, openrouter: { key: "fixture" }, tts: { provider: "openai" as const, voice: "fixture", key: "fixture" } };
    const request = vi.fn<typeof fetch>();
    expect(sharedOpenRouterKey(cfg)).toBeUndefined();
    expect(liveCallKey(cfg)).toBeNull();
    expect(() => speechSource(cfg)).toThrow(STORE_SERVICE_REFUSAL);
    expect(voiceReady(cfg)).toBe(false);
    expect(() => speak(cfg, "fixture")).toThrow(STORE_SERVICE_REFUSAL);
    expect(imageGenerationReady(cfg)).toBe(false);
    await expect(generateImageWith(cfg, { provider: "openai", model: "fixture" }, { prompt: "fixture" }, request)).rejects.toThrow(STORE_SERVICE_REFUSAL);
    expect(request).not.toHaveBeenCalled();
  });

  it("uses only the built-in API driver even when a workspace supplies a CLI", async () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    const fleet = instanceConfigs({});
    expect(Object.keys(fleet).sort()).toEqual(["openai", "openaiCompat", "openrouter"]);
    expect(Object.values(fleet).every(entry => entry.driver === "openai-compat")).toBe(true);
    const registry = new ProviderRegistry([]);
    await registry.load({ backup: { driver: "codex" } });
    expect(await registry.describe()).toEqual([]);
    await expect(registry.installRuntime("backup")).rejects.toThrow(STORE_INSTALL_REFUSAL);
    expect(freeEngineInstallEnabled({ SEIRA_MAC_APP_STORE: "1", SEIRA_FREE_ENGINE: "1" })).toBe(false);
    expect(augmentedPath()).toBe("");
    expect(findCliCandidates(process.execPath)).toEqual([]);
    expect(() => spawnCli(process.execPath, ["--version"], { stdio: ["pipe", "pipe", "pipe"] })).toThrow(STORE_INSTALL_REFUSAL);
    const error = await new Promise<Error | null>(resolve => execCli(process.execPath, ["--version"], {}, resolve));
    expect(error?.message).toBe(STORE_INSTALL_REFUSAL);
  });

  it("refuses installers before a download or filesystem access", async () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    const download = vi.fn<typeof fetch>();
    const release = STANDALONE_RELEASES[0]!;
    expect(serverInstallFor({ standalone: release }, true)).toBeNull();
    await expect(installStandaloneEngine(release, { fetchImpl: download })).rejects.toThrow(STORE_INSTALL_REFUSAL);
    await expect(installNpmEngine("fixture", { freeBytes: () => 0 })).rejects.toThrow(STORE_INSTALL_REFUSAL);
    expect(antigravityManagedInstallAvailable()).toBe(false);
    await expect(installAntigravityRuntime({ fetchImpl: download })).rejects.toThrow(STORE_INSTALL_REFUSAL);
    await expect(installAgentBrowserBinary({ fetchImpl: download })).rejects.toThrow(STORE_INSTALL_REFUSAL);
    expect(chromeForTestingPin("darwin", "arm64")).toBeNull();
    const pin = { version: "1", platform: "mac-arm64", bytes: 1, sha256: "a".repeat(64) };
    await expect(installChromeForTesting({ dataDir: "", pin, fetchImpl: download })).rejects.toThrow(STORE_INSTALL_REFUSAL);
    expect(download).not.toHaveBeenCalled();
  });

  it("keeps browser, lending and MCP disabled when workspace settings request them", () => {
    vi.stubEnv("SEIRA_MAC_APP_STORE", "1");
    vi.stubEnv("SEIRA_LAN", "1");
    const cfg = { features: { browser: true, sharedComputers: true }, mcpServers: { local: { command: "fixture", enabled: true } } };
    expect(builtInBrowserEnabled(cfg)).toBe(false);
    expect(sharedComputersEnabled(cfg)).toBe(false);
    expect(desktopShared(true, { shareComputer: { enabled: true } })).toBe(false);
    expect(ownerLendingEnabled(cfg)).toBe(false);
    expect(customMcpServers(cfg)).toEqual({});
    expect(resolveAgentBrowserBinary({ exists: () => true })).toBeNull();
    expect(browserEngineStatus()).toEqual({ kind: "unavailable", reason: STORE_INSTALL_REFUSAL, installable: false });
    expect(listenHost(createServer())).toBe("127.0.0.1");
    expect(lanUrl(1234)).toBeNull();
  });
});
