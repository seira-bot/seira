// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OVERVIEW_ELEMENTS, useWhiteboardSnapshot, type PageSnapshot } from "./use-whiteboard-snapshot";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-32 -48 640 480" width="640" height="480"></svg>';
let latest: PageSnapshot | null = null;
function Probe({ seq, count }: { seq: number; count: number }) {
  latest = useWhiteboardSnapshot("wb1", "p1", seq, count);
  return null;
}
let root: Root;
let host: HTMLDivElement;
const fetchMock = vi.fn();
const render = (seq: number, count: number) => act(async () => { root.render(createElement(Probe, { seq, count })); });
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  latest = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(SVG, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("Image", class { src = ""; decode() { return Promise.resolve(); } });
  URL.createObjectURL = vi.fn(() => "blob:svg");
  URL.revokeObjectURL = vi.fn();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the picture of a large page", () => {
  it("loads nothing for a page of 400 elements or fewer", async () => {
    await render(1, OVERVIEW_ELEMENTS);
    await later(5_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(latest).toBeNull();
  });

  it("loads the picture for the current seq once the page has been still for a while, and reads its place from the viewBox", async () => {
    await render(7, 401);
    await later(1_000);
    expect(fetchMock).not.toHaveBeenCalled();
    await later(1_000);
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^\/api\/whiteboards\/wb1\/pages\/p1\/svg\?theme=(dark|light)$/);
    expect(latest).toEqual({ url: "blob:svg", box: { x: -32, y: -48, w: 640, h: 480 }, seq: 7 });
  });

  it("gives no picture once the seq has moved on, and asks for a new one after the page is still again", async () => {
    await render(7, 401);
    await later(2_000);
    expect(latest?.seq).toBe(7);
    await render(8, 401);
    expect(latest).toBeNull();
    await later(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latest?.seq).toBe(8);
  });

  it("makes no request when the page changes again before the wait is over", async () => {
    await render(7, 401);
    await later(1_000);
    await render(8, 401);
    await later(1_000);
    expect(fetchMock).not.toHaveBeenCalled();
    await later(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe("as a bitmap", () => {
    const canvases: Array<{ width: number; height: number }> = [];
    const drawImage = vi.fn();
    beforeEach(() => {
      canvases.length = 0;
      drawImage.mockReset();
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
        canvases.push(this);
        return { drawImage, imageSmoothingQuality: "low" } as unknown as CanvasRenderingContext2D;
      });
      vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
    });
    afterEach(() => vi.restoreAllMocks());

    it("draws the svg once into a PNG sized to twice the window, and gives that address instead of the svg", async () => {
      vi.mocked(URL.createObjectURL).mockReturnValueOnce("blob:svg").mockReturnValueOnce("blob:png");
      await render(7, 401);
      await later(2_000);
      expect(drawImage).toHaveBeenCalledTimes(1);
      const side = Math.min(4096, Math.ceil(Math.max(window.innerWidth, window.innerHeight) * (window.devicePixelRatio || 1) * 2));
      expect(canvases[0]).toMatchObject({ width: side, height: Math.round(480 * (side / 640)) });
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:svg");
      expect(latest).toEqual({ url: "blob:png", box: { x: -32, y: -48, w: 640, h: 480 }, seq: 7 });
    });

    it("keeps the svg address when the bitmap cannot be drawn", async () => {
      drawImage.mockImplementation(() => { throw new Error("size"); });
      await render(7, 401);
      await later(2_000);
      expect(latest?.url).toBe("blob:svg");
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:svg");
    });
  });
});
