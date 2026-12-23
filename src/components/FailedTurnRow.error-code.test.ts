// An engine or provider failure shows its SEI- code after the sentence, in a chat and in a room, the way a refused request does.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import { failedTurnTool } from "../../shared/failed-turn";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { dispatch: vi.fn(), advanced: false, ownerOrAdmin: null as boolean | null, bots: [] as Bot[], config: {} as Record<string, unknown> };
});
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.config, instances: [] as InstanceInfo[], bots: fixture.bots },
    dispatch: fixture.dispatch, refreshInstances: vi.fn(), refreshModels: vi.fn(),
  }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "darwin" }, localComputer: { available: true } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => fixture.advanced,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { FailedTurnRow } = await import("./ChatView");
const { RoomToolChip } = await import("./RoomToolChip");

beforeEach(() => {
  fixture.bots = [{ id: "scout", name: "Scout", computer: "cloud", modelSelection: { instanceId: "claude", model: "m" } } as Bot];
});

const OVERLOADED = "Grok is overloaded right now (HTTP 529). This is usually temporary, so try again in a few minutes.";
const chat = (tool: NonNullable<Message["tool"]>) =>
  renderToStaticMarkup(createElement(FailedTurnRow, { tool, engine: undefined, botId: "scout", threadId: "thread-scout", onRetry: vi.fn() }));
const room = (tool: NonNullable<Message["tool"]>) => renderToStaticMarkup(createElement(RoomToolChip, {
  message: { id: "n", role: "bot", kind: "activity", at: 1, from: { botId: "scout", name: "Scout", color: "blue" }, tool } as Message, roomId: "room",
}));

describe("a failed turn's error code", () => {
  it("follows the sentence in a chat and in a room", () => {
    const tool = failedTurnTool(OVERLOADED, { errorCode: "SEI-ENG-305" });
    expect(tool).toMatchObject({ name: `error: ${OVERLOADED}`, errorCode: "SEI-ENG-305" });
    expect(chat(tool)).toContain(`${OVERLOADED} (SEI-ENG-305)`);
    expect(room(tool)).toContain(`${OVERLOADED} (SEI-ENG-305)`);
  });

  it("follows a partly done turn's cause too", () => {
    expect(chat(failedTurnTool(OVERLOADED, { errorCode: "SEI-ENG-305", partial: true }))).toContain("(SEI-ENG-305)");
  });

  it("shows nothing for a row without one, or for a value that is not a well-formed code", () => {
    expect(chat(failedTurnTool(OVERLOADED))).not.toContain("SEI-");
    expect(chat({ ...failedTurnTool(OVERLOADED), errorCode: "see https://example.com" })).not.toContain("example.com");
  });
});
