// @vitest-environment happy-dom
import { createElement, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAboveKeyboard } from "./use-visible-viewport";

let viewport: EventTarget & { height: number; offsetTop: number; scale: number };
let style: CSSProperties | undefined;
let done = () => {};

const show = (enabled: boolean) => {
  const Probe = () => { style = useAboveKeyboard(enabled); return null; };
  const root = createRoot(document.createElement("div"));
  flushSync(() => root.render(createElement(Probe)));
  done = () => flushSync(() => root.unmount());
};
const change = (next: Partial<typeof viewport>) => flushSync(() => { Object.assign(viewport, next); viewport.dispatchEvent(new Event("resize")); });

beforeEach(() => {
  viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
});
afterEach(() => { done(); vi.unstubAllGlobals(); });

it("fits the app to what the keyboard leaves, and lets go when it closes", () => {
  show(true);
  expect(style).toBeUndefined();
  change({ height: 508, offsetTop: 40 });
  expect(style).toMatchObject({ position: "fixed", top: 40, height: 508, "--visible-height": "508px" });
  change({ height: 844, offsetTop: 0 });
  expect(style).toBeUndefined();
});

it("ignores a browser toolbar, a zoomed page and a chat that did not ask for it", () => {
  show(true);
  change({ height: 780 });
  expect(style).toBeUndefined();
  change({ height: 422, scale: 2 });
  expect(style).toBeUndefined();
  done();
  show(false);
  change({ height: 508, scale: 1 });
  expect(style).toBeUndefined();
});
