import { describe, expect, it } from "vitest";

import { modelVersion } from "./model-version.ts";

const key = (id: string) => modelVersion(id).key;

describe("modelVersion", () => {
  it.each([
    ["claude-opus-5-5", [
      "claude-opus-5-5[1m]", "anthropic/claude-opus-5.5", "openrouter/anthropic/claude-opus-5.5", "Claude-Opus-5-5",
      "claude-opus-5-5-20261104", "claude-opus-5-5@20261104", "us.anthropic.claude-opus-5-5-20261104-v1:0[1m]",
      "global.anthropic.claude-opus-5-5", "amazon-bedrock/eu.anthropic.claude-opus-5-5-v1", "github-copilot/claude-opus-5.5",
      "claude-opus-5-5-high", "claude-opus-5-5-thinking-high", "claude-opus-5-5-thinking-max", "typed::opencode/claude-opus-5-5",
    ]],
    ["gpt-6.2-sol", ["openai/gpt-6.2-sol", "gpt-6.2-sol+priority", "gpt-6.2-sol-xhigh", "gpt-6.2-sol-2026-12-01", "openai-codex/gpt-6.2-sol"]],
    ["gemini-3.8-flash", ["gemini-3.8-flash-high", "models/gemini-3.8-flash", "github-copilot/gemini-3.8-flash"]],
    ["grok-4.7", ["grok-4.7[context=256k,reasoning_effort=high,fast=true]", "x-ai/grok-4.7"]],
    ["grok-4.7-fast", ["grok-4.7-medium-fast"]],
    ["deepseek-v4.1-flash", ["opencode/deepseek-v4.1-flash-free", "venice/deepseek-v4-1-flash", "deepseek/deepseek-v4.1-flash:free"]],
    ["qwen3.5:4b", ["ollama::qwen3.5:4b", "ollama::qwen3.5:4b-seira-64k", "lmstudio::qwen/qwen3.5:4b"]],
    ["qwen3", ["ollama::qwen3", "ollama::qwen3:latest", "ollama::qwen3:latest-seira-64k"]],
  ])("puts every spelling of %s in one version", (model, spellings) => {
    expect(new Set(spellings.map(key))).toEqual(new Set([key(model)]));
  });

  it.each([
    ["gpt-6.2-sol", "gpt-6.3-astra"],
    ["gpt-6.2-sol", "gpt-6.3-sol"],
    ["claude-opus-5", "claude-opus-5-5"],
    ["grok-4", "grok-4-fast"],
    ["gpt-5.1-codex", "gpt-5.1-codex-max"],
    ["qwen3.8", "qwen3.8-max"],
    ["kimi-k2", "kimi-k2-thinking"],
    ["mistral-large-2407", "mistral-large-2512"],
    ["deepseek-v4-flash", "deepseek-v4-flash-0731"],
    ["mistral-medium", "mistral"],
    ["gemini-3.8-pro", "gemini-3.8-pro-preview"],
    ["qwen3.5:4b", "qwen3.5:9b"],
    ["nova-3.5b", "nova-3-5b"],
    ["anthropic.claude-v1", "anthropic.claude-v2"],
    ["acme/large", "mistralai/large"],
  ])("keeps %s and %s apart", (one, other) => {
    expect(key(one)).not.toBe(key(other));
  });

  it("gives an invented future model a version of its own, under the id that was recorded", () => {
    const known = ["claude-opus-5", "claude-opus-5-5", "gpt-6.2-sol", "gpt-6.3-astra", "gemini-4-argon", "grok-4.7", "nova-pro"];
    const future = [
      "claude-opus-6", "claude-opus-5-6", "claude-saga-1", "claude-opus-55", "gpt-6.4-nebula", "gpt-60-sol", "gemini-5-xenon",
      "grok-4.7.1", "zephyr-9.1-ultra", "acme/zephyr-9.1-ultra", "newlab::orbit-x", "nova-pro-2", "orbit", "claude-opus-5-20269999",
    ];
    for (const id of future) expect(modelVersion(id).id).toBe(id);
    expect(new Set([...known, ...future].map(key)).size).toBe(known.length + future.length);
  });

  it("reads the wrappers around an invented future model too", () => {
    expect(modelVersion("us.anthropic.claude-saga-7-2-20310115-v1:0")).toEqual({ key: "claude-saga-7-2", id: "claude-saga-7-2" });
    expect(modelVersion("openrouter/openai/gpt-9.1-Nebula-high")).toEqual({ key: "gpt-9-1-nebula", id: "gpt-9.1-Nebula" });
  });

  it.each(["", "auto", "default[]", "agent-default", "opus", "[1m]", "-free", "openai/", "anthropic."])("never drops the odd id %j", (id) => {
    const version = modelVersion(id);
    expect(version.id === "").toBe(id === "");
    expect(modelVersion(version.id)).toEqual(version);
  });
});
