import { describe, expect, it } from "vitest";

import {
  FIT_VIEW,
  IMAGE_ZOOM_MAX,
  IMAGE_ZOOM_MIN,
  actualSizeScale,
  clampPan,
  clampZoom,
  pinchDistance,
  stepZoom,
  wheelZoomScale,
  zoomAtPoint,
} from "./image-viewer-zoom";

describe("image viewer zoom and pan math", () => {
  const image = { width: 400, height: 300 };
  const viewport = { width: 800, height: 600 };

  it("clamps zoom between min and max and handles non-finite input", () => {
    expect(clampZoom(0.2)).toBe(IMAGE_ZOOM_MIN);
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(3)).toBe(3);
    expect(clampZoom(50)).toBe(IMAGE_ZOOM_MAX);
    expect(clampZoom(Number.NaN)).toBe(IMAGE_ZOOM_MIN);
  });

  it("clamps pan so the image stays within view and resets at fit", () => {
    expect(clampPan(100, -100, 1, image, viewport)).toEqual({ x: 0, y: 0 });
    // At 2x scale, 400x300 becomes 800x600 — exact fit to viewport, max pan is 0.
    expect(clampPan(50, 50, 2, image, viewport)).toEqual({ x: 0, y: 0 });
    // At 4x scale, 400x300 becomes 1600x1200 — maxX is (1600-800)/2 = 400, maxY is 300.
    expect(clampPan(999, -999, 4, image, viewport)).toEqual({ x: 400, y: -300 });
  });

  it("zooms around the pointer and clamps back to fit at scale 1", () => {
    const zoomed = zoomAtPoint(FIT_VIEW, 4, { x: 100, y: 50 }, image, viewport);
    expect(zoomed.scale).toBe(4);
    expect(zoomed.x).toBe(-300);
    expect(zoomed.y).toBe(-150);
    expect(zoomAtPoint(zoomed, 1, { x: 100, y: 50 }, image, viewport)).toEqual(FIT_VIEW);
  });

  it("steps zoom in and out and snaps near-fit back to fit", () => {
    const once = stepZoom(FIT_VIEW, 1, image, viewport);
    expect(once.scale).toBeGreaterThan(1);
    const back = stepZoom(once, -1, image, viewport);
    expect(back).toEqual(FIT_VIEW);
  });

  it("computes actual size scale with fallback and caps at max zoom", () => {
    expect(actualSizeScale({ width: 1600, height: 1200 }, { width: 400, height: 300 })).toBe(4);
    expect(actualSizeScale({ width: 200, height: 150 }, { width: 400, height: 300 })).toBe(2);
    expect(actualSizeScale({ width: 20000, height: 10000 }, { width: 400, height: 200 })).toBe(IMAGE_ZOOM_MAX);
  });

  it("computes pinch distance and wheel zoom direction", () => {
    expect(pinchDistance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(wheelZoomScale(2, -100)).toBeGreaterThan(2);
    expect(wheelZoomScale(2, 100)).toBeLessThan(2);
  });
});
