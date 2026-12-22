// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePanelStepFocus } from "./use-panel-step-focus";

type Pane = "owners" | "threads" | "chat";

const fallback = vi.fn();
let root: Root;
let host: HTMLDivElement;

function Steps({ pane }: { pane: Pane }) {
  usePanelStepFocus(pane, { id: "atlas", threadId: "atlas-two" }, fallback);
  return createElement("div", null,
    pane === "owners" && createElement("nav", { "data-sidebar-root": "" },
      createElement("div", { role: "button", tabIndex: 0, "data-sidebar-bot-row": "nova" }, "Nova"),
      createElement("div", { role: "button", tabIndex: 0, "data-sidebar-bot-row": "atlas" }, "Atlas")),
    pane === "threads" && createElement("section", { "data-panel-pane": "threads" },
      createElement("h2", null, "Atlas"),
      createElement("button", { "data-panel-thread": "atlas-main" }, "First"),
      createElement("button", { "data-panel-thread": "atlas-two" }, "Second")),
    pane === "chat" && createElement("main", { "data-look": "chat" },
      createElement("div", { "data-chathead-identity": "" }, "Second"),
      createElement("textarea", { autoFocus: true })));
}

const show = (pane: Pane) => act(async () => root.render(createElement(Steps, { pane })));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fallback.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Panel phone step focus", () => {
  it("uses the old focus on the first step it shows", async () => {
    await show("chat");
    expect(fallback).toHaveBeenCalledWith("chat");
  });

  it("lands on the step's heading going forward", async () => {
    await show("owners");
    await show("threads");
    expect(document.activeElement).toBe(document.querySelector('[data-panel-pane="threads"] h2'));
    await show("chat");
    expect(document.activeElement).toBe(document.querySelector("[data-chathead-identity]"));
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("lands on the row you came from going back", async () => {
    await show("chat");
    await show("threads");
    expect(document.activeElement).toBe(document.querySelector('[data-panel-thread="atlas-two"]'));
    await show("owners");
    expect(document.activeElement).toBe(document.querySelector('[data-sidebar-bot-row="atlas"]'));
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});
