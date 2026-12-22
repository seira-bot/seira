import { describe, expect, it } from "vitest";
import { AcpReportedFailure, acpRuntimeFailure } from "./failure-words.ts";

describe("acpRuntimeFailure: an MCP server that failed to connect at session start", () => {
  it("says the connected apps could not be set up when dsh's composio client fails", () => {
    const error = new Error("Internal error: mcp-client(composio): initial connection or tool synchronization failed (session/new)");
    expect(acpRuntimeFailure(error, "DeepSeek Harness")).toMatchObject({
      message: "Connected apps couldn't be set up, so DeepSeek Harness couldn't start this reply. Try again, or switch this bot to another AI.",
      text: { key: "chat.notice.acpMcpAppsFailed", params: { provider: "DeepSeek Harness" } },
    });
  });

  it("names any other MCP server that could not be set up", () => {
    const error = new Error("mcp-client(github): initial connection or tool synchronization failed");
    expect(acpRuntimeFailure(error, "DeepSeek Harness")).toMatchObject({
      message: "The \"github\" MCP server couldn't be set up, so DeepSeek Harness couldn't start this reply. Try again, or switch this bot to another AI.",
      text: { key: "chat.notice.acpMcpServerFailed", params: { server: "github", provider: "DeepSeek Harness" } },
    });
  });

  it("leaves other errors as they were", () => {
    expect(acpRuntimeFailure(new Error("mcp-client(composio): tool call failed"), "DeepSeek Harness"))
      .toEqual({ message: "mcp-client(composio): tool call failed" });
    expect(acpRuntimeFailure(new Error("Something else broke"), "Grok")).toEqual({ message: "Something else broke" });
  });

  it("keeps the error when the MCP failure is only quoted in other diagnostics", () => {
    const message = "Internal error: model request failed; earlier: mcp-client(composio): initial connection or tool synchronization failed (session/prompt)";
    expect(acpRuntimeFailure(new Error(message), "DeepSeek Harness")).toEqual({ message });
  });

  it("keeps account wording that comes without a message", () => {
    const error = new Error("mcp-client(composio): initial connection or tool synchronization failed");
    const text = { key: "chat.notice.acpNoReason", params: { provider: "DeepSeek Harness" } } as const;
    expect(acpRuntimeFailure(error, "DeepSeek Harness", { text })).toEqual({ message: error.message, text });
  });
});

describe("acpRuntimeFailure: error codes", () => {
  it("codes a failure by its words first, and by the provider's class when its words name none", () => {
    expect(acpRuntimeFailure(new Error("Internal error: API error (status 529 Overloaded) (session/prompt)"), "Grok", undefined, "upstream_outage"))
      .toMatchObject({ errorCode: "SEI-ENG-305" });
    expect(acpRuntimeFailure(new Error("UPSTREAM_UNAVAILABLE"), "OpenCode", undefined, "upstream_outage"))
      .toEqual({ message: "UPSTREAM_UNAVAILABLE", errorCode: "SEI-ENG-308" });
    expect(acpRuntimeFailure(new Error("Something else broke"), "Grok")).toEqual({ message: "Something else broke" });
  });

  it("codes the account's own wording by the provider's class", () => {
    expect(acpRuntimeFailure(new Error("401"), "Copilot", { message: "Sign in to Copilot again." }, "invalid_credentials"))
      .toEqual({ message: "Sign in to Copilot again.", text: undefined, errorCode: "SEI-ENG-213" });
  });

  it("keeps the code of a failure the agent reported as a reply", () => {
    const failure = new AcpReportedFailure({ message: "Grok is overloaded right now.", errorCode: "SEI-ENG-305" }, false);
    expect(acpRuntimeFailure(failure, "Grok")).toMatchObject({ errorCode: "SEI-ENG-305" });
  });
});
