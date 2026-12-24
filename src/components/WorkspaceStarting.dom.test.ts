// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchStartingWorkspace } from "@/lib/workspace-starting";
import { WorkspaceStarting } from "./WorkspaceStarting";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Place = { name: string | null } | null;
let say: (place: Place) => void;
let root: Root;
let stop: () => void;
let composer: HTMLTextAreaElement;
const shortcut = vi.fn();

const dialog = () => document.querySelector<HTMLDialogElement>("dialog[data-workspace-starting]");
const starting = (place: Place) => act(() => say(place));
const press = (key: string) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  composer.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  window.ogb = { environments: { onStarting: (callback: (place: Place) => void) => { say = callback; callback(null); return () => {}; } } } as unknown as Window["ogb"];
  stop = watchStartingWorkspace();
  window.addEventListener("keydown", shortcut, { capture: true });
  composer = document.body.appendChild(document.createElement("textarea"));
  composer.value = "Half a message";
  composer.focus();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(createElement(StrictMode, null, createElement(WorkspaceStarting))));
});

afterEach(() => {
  act(() => root.unmount());
  stop();
  window.removeEventListener("keydown", shortcut, { capture: true });
  shortcut.mockClear();
  document.body.innerHTML = "";
  delete window.ogb;
});

it("covers the page with the name of the workspace, and gives the page back as it was", () => {
  expect(dialog()).toBeNull();
  starting({ name: "Side project" });
  expect(dialog()!.open).toBe(true);
  expect(dialog()!.textContent).toBe("Starting Side project…");
  starting(null);
  expect(dialog()).toBeNull();
  expect(composer.value).toBe("Half a message");
});

it("says This computer for the workspace without a name of its own", () => {
  starting({ name: null });
  expect(dialog()!.textContent).toBe("Starting This computer…");
});

it("is announced once: the focused dialog has the text as its name, and there is no live region", () => {
  starting({ name: "Side project" });
  expect(document.activeElement).toBe(dialog());
  expect(document.getElementById(dialog()!.getAttribute("aria-labelledby")!)!.textContent).toBe("Starting Side project…");
  expect(document.querySelector("[role=status], [role=alert], [aria-live]")).toBeNull();
  expect(dialog()!.querySelector("svg")!.getAttribute("class")).toContain("motion-reduce:animate-none");
});

it("keeps the app's own shortcuts quiet meanwhile, and Escape does not close it", () => {
  press("k");
  expect(shortcut).toHaveBeenCalledTimes(1);
  starting({ name: "Side project" });
  expect(press("q").defaultPrevented, "the app menu still gets its keys").toBe(false);
  expect(press("Escape").defaultPrevented).toBe(true);
  expect(shortcut).toHaveBeenCalledTimes(1);
  dialog()!.dispatchEvent(new Event("cancel", { cancelable: true }));
  expect(dialog()!.open).toBe(true);
  starting(null);
  press("k");
  expect(shortcut).toHaveBeenCalledTimes(2);
});

it("takes no file dropped on the window while the workspace starts", () => {
  const dropped = vi.fn();
  window.addEventListener("drop", dropped);
  starting({ name: "Side project" });
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  document.body.dispatchEvent(drop);
  window.removeEventListener("drop", dropped);
  expect(dropped).not.toHaveBeenCalled();
  expect(drop.defaultPrevented, "the window does not open the file either").toBe(true);
});

it("leaves the caret where it was when the person clicks meanwhile", () => {
  starting({ name: "Side project" });
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  dialog()!.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
});
