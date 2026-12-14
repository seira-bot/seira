import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { CustomAcpDriver } from "./custom.ts";
import { removeTempDir } from "../../testing/cleanup.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

describe("CustomAcpDriver config", () => {
  it("teaches instead of ENOENT when the command is missing or blank", async () => {
    expect(() => CustomAcpDriver.decodeConfig({})).toThrow(/Set CLI|config\.json/);
    expect(() => CustomAcpDriver.decodeConfig({ cli: "   " })).toThrow(/<your-agent> acp/);
    await expect(
      CustomAcpDriver.create({
        instanceId: "custom-blank",
        displayName: undefined,
        environment: {},
        enabled: true,
        config: CustomAcpDriver.defaultConfig(),
      }),
    ).rejects.toThrow(/<your-agent> acp/);
  });

  it("keeps a real command verbatim, wrapper strings included", () => {
    expect(CustomAcpDriver.decodeConfig({ cli: "fx acp", fullAuto: true })).toMatchObject({
      cli: "fx acp",
      fullAuto: true,
    });
  });

  it("advertises the custom rail, multi-instance, and the passthrough model", () => {
    expect(CustomAcpDriver.metadata).toMatchObject({
      access: "custom",
      supportsMultipleInstances: true,
    });
    expect(CustomAcpDriver.models).toEqual({
      default: "agent-default",
      options: [{ id: "agent-default", label: "Agent default", custom: true }],
    });
    expect(CustomAcpDriver.install).toBeUndefined();
  });
});

describe("CustomAcpDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  const savedTmpdir = process.env.TMPDIR;

  const create = async (environment: Record<string, string> = {}) => {
    instance = await CustomAcpDriver.create({
      instanceId: "custom-test",
      displayName: "Custom Test",
      environment,
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "seira-custom-acp-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.FAKE_ACP_VERSION_REJECT;
    delete process.env.FAKE_ACP_AGENT_NAME;
    delete process.env.FAKE_ACP_AGENT_VERSION;
    delete process.env.FAKE_ACP_RPC_FAILURE_METHOD;
    delete process.env.FAKE_ACP_RPC_FAILURE_FILE;
    if (savedTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmpdir;
    delete process.env.XAI_API_KEY;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("runs a full turn through an arbitrary ACP CLI with canonical events", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-custom", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed",
      "item.started",
      "item.completed",
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "customAcp")).toBe(true);
    const text = recorder.events.find((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")!;
    expect((text as { text?: string }).text).toBe("hello from fake acp");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("names the person's own agent in what it tells them, never \"Custom (ACP)\"", async () => {
    process.env.FAKE_ACP_MODE = "empty-reply";
    await create();
    await instance.adapter.sendTurn({ threadId: "t-custom-name", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");
    expect(recorder.events.find((e) => e.type === "runtime.error")).toMatchObject({ message: "Custom Test finished without replying." });
  });

  it("passes instance env to the child but strips foreign provider keys", async () => {
    process.env.XAI_API_KEY = "xai-should-not-leak";
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create({ MY_AGENT_TOKEN: "tok-123" });
    await instance.adapter.sendTurn({ threadId: "t-custom-env", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string | undefined> };
    expect(seen.env.MY_AGENT_TOKEN).toBe("tok-123");
    expect(seen.env.XAI_API_KEY).toBeUndefined();
  });

  it("reports available with a working CLI and no sign-in requirement", async () => {
    await create();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available" });
  });

  it("reads the version from the initialize answer when the CLI rejects --version", async () => {
    process.env.FAKE_ACP_VERSION_REJECT = "1";
    process.env.FAKE_ACP_AGENT_NAME = "mcode";
    process.env.FAKE_ACP_AGENT_VERSION = "0.8.5";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "available", version: "0.8.5" });
  });

  it("stays unavailable when the CLI rejects --version and initialize names no usable version", async () => {
    process.env.FAKE_ACP_VERSION_REJECT = "1";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("version check failed") });
  });

  it("stays unavailable when the CLI rejects --version and initialize fails", async () => {
    process.env.FAKE_ACP_VERSION_REJECT = "1";
    process.env.FAKE_ACP_MODE = "exit-early";
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("version check failed") });
  });

  it("stays unavailable when the CLI rejects --version and initialize answers with an error", async () => {
    process.env.FAKE_ACP_VERSION_REJECT = "1";
    process.env.FAKE_ACP_AGENT_NAME = "mcode";
    process.env.FAKE_ACP_AGENT_VERSION = "0.8.5";
    process.env.FAKE_ACP_RPC_FAILURE_METHOD = "initialize";
    process.env.FAKE_ACP_RPC_FAILURE_FILE = join(scratch, "initialize-failure.json");
    writeFileSync(process.env.FAKE_ACP_RPC_FAILURE_FILE, JSON.stringify({ code: -32603, message: "initialize failed" }));
    await create();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("version check failed") });
  });

  it("settles as unavailable when the probe cannot make its temp folder", async () => {
    process.env.FAKE_ACP_VERSION_REJECT = "1";
    process.env.FAKE_ACP_AGENT_NAME = "mcode";
    process.env.FAKE_ACP_AGENT_VERSION = "0.8.5";
    await create();
    process.env.TMPDIR = join(scratch, "missing", "tmp");
    const snapshot = await Promise.race([
      instance.snapshot(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("snapshot never settled")), 5_000)),
    ]);
    expect(snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining("version check failed") });
  });
});
