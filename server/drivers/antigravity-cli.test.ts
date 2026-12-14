import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

import { ensureDirs } from "../config.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { antigravityTokenPath } from "./antigravity-acp.ts";
import { AntigravityDriver } from "./antigravity.ts";

const fakeAcp = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts")).href;

async function cliFixture(environment: Record<string, string> = {}, managedToken = false) {
  ensureDirs();
  const instanceId = randomUUID();
  const token = antigravityTokenPath(instanceId);
  if (managedToken) {
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}", { mode: 0o600 });
  }
  const cwd = mkdtempSync(join(tmpdir(), "antigravity cli "));
  onTestFinished(() => removeTempDir(cwd));
  const executable = join(cwd, "agy");
  const dump = join(cwd, "launch");
  const rpc = join(cwd, "rpc.jsonl");
  const refusal = join(cwd, "refusal.json");
  writeFileSync(executable, `#!/usr/bin/env node
if (process.argv.length !== 3 || process.argv[2] !== "acp") throw new Error("Expected agy acp");
if ("ANTIGRAVITY_HARNESS_PATH" in process.env || "AGY_ADC_AUTH" in process.env || "ANTHROPIC_API_KEY" in process.env || "AGY_ACP_DEFAULT_MODEL" in process.env) throw new Error("Unexpected CLI environment");
import(${JSON.stringify(fakeAcp)});
`, { mode: 0o700 });
  const instance = await AntigravityDriver.create({
    instanceId, displayName: "Antigravity CLI", enabled: true,
    config: { cli: `${executable} acp`, fullAuto: false },
    environment: {
      AGY_ADC_AUTH: "true",
      ANTHROPIC_API_KEY: "synthetic",
      ANTIGRAVITY_HARNESS_PATH: "unrelated",
      FAKE_ACP_AUTH_METHOD: "oauth-personal",
      FAKE_ACP_AGENT_VERSION: "1.5.30",
      FAKE_ACP_MODELS: "cli-model",
      FAKE_ACP_MODES: "default,accept-edits,auto,plan",
      FAKE_ACP_DUMP: dump,
      FAKE_ACP_RPC_APPEND_FILE: rpc,
      FAKE_ACP_RPC_FAILURE_FILE: refusal,
      FAKE_ACP_RPC_FAILURE_METHOD: "session/new",
      ...environment,
    },
  });
  onTestFinished(() => instance.dispose());
  await instance.startupModelRefresh;
  const clientName = () => JSON.parse(readFileSync(`${dump}.initialize.json`, "utf8")).clientInfo.name;
  const methods = () => readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line).method);
  expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false });
  expect(instance.localAuthenticationOnly).toBe(true);
  expect(await instance.startAuthentication!()).toMatchObject({ phase: "succeeded", flowId: null });
  expect(clientName()).toBe("seira");
  expect((await instance.snapshot()).authenticated).toBe(false);
  expect(instance.authenticationAccepted!(null)).toBe("accepted");
  await instance.refreshModels!();
  expect(clientName()).toBe("seira");
  expect(instance.models.options.map((option) => option.id)).toEqual(["cli-model"]);
  expect((await instance.snapshot()).authenticated).toBe(true);

  const recorder = recordEvents(instance.adapter);
  const turn = async (approvalMode: "full" | "ask" | "edits", resumeCursor?: string) => {
    const { turnId } = await instance.adapter.sendTurn({ threadId: "native", text: "hello", model: "cli-model", cwd, approvalMode, resumeCursor, recoveryText: resumeCursor ? "earlier messages" : undefined });
    return recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
  };
  return { instance, turn, token, refusal, methods, clientName, prompts: `${dump}.prompts.jsonl`, events: recorder.events };
}

describe.skipIf(process.platform === "win32")("Antigravity CLI with agy acp", () => {
  it("uses the accepted CLI sign-in for models and chat without another OAuth request", async () => {
    const { instance, turn, token, methods, clientName, prompts } = await cliFixture();
    expect(await turn("full")).toMatchObject({ ok: true });
    expect(clientName()).toBe("seira");
    expect(JSON.parse(readFileSync(prompts, "utf8"))).toMatchObject({ mode: "auto", model: "cli-model" });
    expect(methods().filter((method) => method === "authenticate")).toHaveLength(1);
    expect(existsSync(token)).toBe(false);
    await instance.signOut!();
    expect((await instance.snapshot()).authenticated).toBe(false);
    expect(await turn("full")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect(methods().filter((method) => method === "session/prompt")).toHaveLength(1);
  });

  it("keeps the managed login separate when the CLI rejects a session and the user signs out", async () => {
    const { instance, turn, token, refusal, methods } = await cliFixture({}, true);
    writeFileSync(refusal, JSON.stringify({ code: -32000, message: "Authentication required" }));
    expect(await turn("full")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect((await instance.snapshot()).authenticated).toBe(false);
    expect(methods()).not.toContain("session/prompt");
    await instance.signOut!();
    expect(readFileSync(token, "utf8")).toBe("{}");
  });

  it("stops on a rejected resume before it can replay history", async () => {
    const { instance, turn, refusal, methods } = await cliFixture({ FAKE_ACP_RPC_FAILURE_METHOD: "session/resume" });
    writeFileSync(refusal, JSON.stringify({ code: -32000, message: "Authentication required" }));
    const before = methods().length;
    expect(await turn("full", "saved-session")).toMatchObject({ ok: false, stopReason: "auth_required" });
    expect((await instance.snapshot()).authenticated).toBe(false);
    const requests = methods().slice(before);
    expect(requests).toContain("session/resume");
    expect(requests).not.toContain("session/new");
    expect(requests).not.toContain("session/prompt");
  });

  it("does not expose CLI authentication errors to the user", async () => {
    await expect(cliFixture({ FAKE_ACP_MODE: "authenticate-failed" })).rejects.toThrow(
      /^Antigravity CLI sign-in failed\. Run agy acp --login on the computer running Seira\. Then try again\.$/u,
    );
  });

  const cases: { approval: "ask" | "edits" | "full"; environment: Record<string, string>; error: string }[] = [
    { approval: "ask", environment: {}, error: "cannot confirm that it will ask" },
    { approval: "edits", environment: {}, error: "cannot confirm that it will ask" },
    { approval: "full", environment: { FAKE_ACP_MODES: "default,plan" }, error: "offers no mode that gives Full access" },
    { approval: "full", environment: { FAKE_ACP_EMPTY_MODE_ACK: "1" }, error: "did not apply auto permission mode" },
  ];
  it.each(cases)("stops before the prompt if the CLI cannot confirm $approval with $environment", async ({ approval, environment, error }) => {
    const { turn, methods, events } = await cliFixture(environment);
    expect(await turn(approval)).toMatchObject({ ok: false });
    expect(events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: expect.stringContaining(error) }));
    expect(methods()).not.toContain("session/prompt");
  });
});
