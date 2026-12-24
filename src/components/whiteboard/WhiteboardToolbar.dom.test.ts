// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import en from "@/locales/en.json";
import { TOOLS, toolForKey, WhiteboardToolbar } from "./WhiteboardToolbar";
import { DEFAULT_OPTIONS } from "./whiteboard-model";
import type { ToolId } from "./whiteboard-model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function show(readOnly: boolean, tool: ToolId = "select") {
  const picked = vi.fn();
  const changed = vi.fn();
  await act(async () => root.render(createElement(WhiteboardToolbar, { tool, readOnly, options: DEFAULT_OPTIONS, onTool: picked, onOptions: changed })));
  return { picked, changed, buttons: [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] [data-wb-tool]')] };
}

it("offers nine tools, each with its name under the icon and a one-key shortcut (AC-31)", async () => {
  const { buttons } = await show(false);
  expect(buttons.map((button) => button.dataset.wbTool)).toEqual(["select", "hand", "sticky", "shape", "arrow", "text", "pen", "frame", "image"]);
  expect(buttons.map((button) => button.textContent)).toEqual(["Select", "Move", "Note", "Shape", "Arrow", "Text", "Draw", "Section", "Picture"]);
  for (const button of buttons) {
    expect(button.getAttribute("aria-label")).toBe(button.textContent);
    expect(button.getAttribute("aria-keyshortcuts")).toMatch(/^[A-Z]$/);
  }
  expect(host.querySelector('[role="toolbar"]')?.getAttribute("aria-label")).toBe(en["whiteboard.tools"]);
  expect(TOOLS.map((tool) => tool.key).join("")).toBe("vhsratpefi");
  expect(new Set(TOOLS.map((tool) => tool.key)).size).toBe(TOOLS.length);
});

it("maps each shortcut key to its tool, in either case", () => {
  for (const tool of TOOLS) {
    expect(toolForKey(tool.key)).toBe(tool.id);
    expect(toolForKey(tool.key.toUpperCase())).toBe(tool.id);
  }
  expect(toolForKey("z")).toBeUndefined();
});

it("marks the chosen tool as pressed and reports a click", async () => {
  const { picked, buttons } = await show(false, "pen");
  expect(buttons.filter((button) => button.getAttribute("aria-pressed") === "true").map((button) => button.dataset.wbTool)).toEqual(["pen"]);
  await act(async () => buttons.find((button) => button.dataset.wbTool === "shape")!.click());
  expect(picked).toHaveBeenCalledWith("shape");
});

it("disables every editing tool with a one-line reason for a person who can only look (AC-08)", async () => {
  const { picked, buttons } = await show(true);
  const disabled = buttons.filter((button) => button.getAttribute("aria-disabled") === "true").map((button) => button.dataset.wbTool);
  expect(disabled).toEqual(["sticky", "shape", "arrow", "text", "pen", "frame", "image"]);
  for (const button of buttons.filter((one) => one.getAttribute("aria-disabled") === "true")) {
    expect(button.title).toBe(en["whiteboard.tool.viewOnly"]);
    expect(host.querySelector(`#${CSS.escape(button.getAttribute("aria-describedby")!)}`)?.textContent).toBe(en["whiteboard.tool.viewOnly"]);
  }
  await act(async () => buttons.find((button) => button.dataset.wbTool === "sticky")!.click());
  expect(picked).not.toHaveBeenCalled();
  await act(async () => buttons.find((button) => button.dataset.wbTool === "hand")!.click());
  expect(picked).toHaveBeenCalledWith("hand");
});

it("lets a person who can edit pick the Image tool", async () => {
  const { picked, buttons } = await show(false);
  const image = buttons.find((button) => button.dataset.wbTool === "image")!;
  expect(image.getAttribute("aria-disabled")).toBeNull();
  await act(async () => image.click());
  expect(picked).toHaveBeenCalledWith("image");
});

it("offers six named shapes while Shape is chosen, and reports the one picked", async () => {
  expect((await show(false)).buttons).toHaveLength(9);
  expect(host.querySelector("[data-wb-shapes]")).toBeNull();
  const { changed } = await show(false, "shape");
  const shapes = [...host.querySelectorAll<HTMLButtonElement>("[data-wb-shape]")];
  expect(shapes.map((one) => one.textContent)).toEqual(["Box", "Circle", "Choice", "Triangle", "Storage", "Cloud"]);
  expect(shapes.filter((one) => one.getAttribute("aria-pressed") === "true").map((one) => one.dataset.wbShape)).toEqual(["rounded"]);
  await act(async () => shapes[3]!.click());
  expect(changed).toHaveBeenCalledWith({ shape: "triangle" });
});

it("keeps the eraser with the drawing options, and picking a color goes back to drawing", async () => {
  const pen = await show(false, "pen");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-wb-tool="eraser"]')!.click());
  expect(pen.picked).toHaveBeenCalledWith("eraser");
  const eraser = await show(false, "eraser");
  expect(eraser.buttons.find((button) => button.dataset.wbTool === "pen")!.getAttribute("aria-pressed")).toBe("true");
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-wb-pen-options] [aria-label="${en["whiteboard.ink.red"]}"]`)!.click());
  expect(eraser.changed).toHaveBeenCalledWith({ ink: "red" });
  expect(eraser.picked).toHaveBeenCalledWith("pen");
});
