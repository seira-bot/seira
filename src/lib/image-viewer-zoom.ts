export const IMAGE_ZOOM_MIN = 1;
export const IMAGE_ZOOM_MAX = 8;
export const IMAGE_ZOOM_STEP = 1.25;
export const IMAGE_ZOOM_FALLBACK_ACTUAL = 2;

export interface ImageZoomState {
  scale: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export const FIT_VIEW: ImageZoomState = { scale: IMAGE_ZOOM_MIN, x: 0, y: 0 };

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return IMAGE_ZOOM_MIN;
  return Math.min(IMAGE_ZOOM_MAX, Math.max(IMAGE_ZOOM_MIN, scale));
}

/**
 * Clamp pan offsets so the scaled image stays within reach of the viewport.
 * At fit (`scale <= 1`), the image is centered at `(0, 0)`.
 */
export function clampPan(
  x: number,
  y: number,
  scale: number,
  image: Size,
  viewport: Size,
): Point {
  const clampedScale = clampZoom(scale);
  if (clampedScale <= IMAGE_ZOOM_MIN) return { x: 0, y: 0 };
  const maxX = Math.max(0, (image.width * clampedScale - viewport.width) / 2);
  const maxY = Math.max(0, (image.height * clampedScale - viewport.height) / 2);
  const clamp = (value: number, limit: number) =>
    Number.isFinite(value) ? Math.min(limit, Math.max(-limit, value)) : 0;
  return { x: clamp(x, maxX), y: clamp(y, maxY) };
}

/** Zoom toward a pointer offset relative to the center of the viewport. */
export function zoomAtPoint(
  state: ImageZoomState,
  nextScale: number,
  pointerOffset: Point,
  image: Size,
  viewport: Size,
): ImageZoomState {
  const scale = clampZoom(nextScale);
  if (scale <= IMAGE_ZOOM_MIN) return FIT_VIEW;
  const ratio = scale / state.scale;
  const rawX = pointerOffset.x - (pointerOffset.x - state.x) * ratio;
  const rawY = pointerOffset.y - (pointerOffset.y - state.y) * ratio;
  const pan = clampPan(rawX, rawY, scale, image, viewport);
  return { scale, x: pan.x, y: pan.y };
}

export function stepZoom(
  state: ImageZoomState,
  direction: 1 | -1,
  image: Size,
  viewport: Size,
): ImageZoomState {
  const target = direction === 1 ? state.scale * IMAGE_ZOOM_STEP : state.scale / IMAGE_ZOOM_STEP;
  const snapped = target <= IMAGE_ZOOM_MIN + 0.02 ? IMAGE_ZOOM_MIN : target;
  return zoomAtPoint(state, snapped, { x: 0, y: 0 }, image, viewport);
}

/** Scale factor that displays the image at 1:1 natural pixels (or 2× fallback if already fitted larger). */
export function actualSizeScale(natural: Size, fitted: Size): number {
  if (natural.width <= 0 || natural.height <= 0 || fitted.width <= 0 || fitted.height <= 0) {
    return IMAGE_ZOOM_FALLBACK_ACTUAL;
  }
  const ratio = Math.max(natural.width / fitted.width, natural.height / fitted.height);
  return clampZoom(ratio > 1.05 ? ratio : IMAGE_ZOOM_FALLBACK_ACTUAL);
}

export function pinchDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Translate Chromium/macOS wheel delta (touchpad pinch sends `ctrlKey: true`) into a zoom scale. */
export function wheelZoomScale(currentScale: number, deltaY: number): number {
  const clampedDelta = Math.max(-120, Math.min(120, deltaY));
  return clampZoom(currentScale * Math.exp(-clampedDelta * 0.01));
}
