import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import {
  FIT_VIEW,
  IMAGE_ZOOM_MIN,
  actualSizeScale,
  clampPan,
  pinchDistance,
  stepZoom,
  wheelZoomScale,
  zoomAtPoint,
  type ImageZoomState,
  type Point,
  type Size,
} from "./image-viewer-zoom";

function elementSize(el: HTMLElement | null): Size {
  if (!el) return { width: 0, height: 0 };
  const rect = el.getBoundingClientRect();
  return {
    width: rect.width || el.clientWidth || 0,
    height: rect.height || el.clientHeight || 0,
  };
}

function viewportCenterOffset(el: HTMLElement | null, clientX: number, clientY: number): Point {
  if (!el) return { x: 0, y: 0 };
  const rect = el.getBoundingClientRect();
  return {
    x: clientX - (rect.left + rect.width / 2),
    y: clientY - (rect.top + rect.height / 2),
  };
}

export function useImageViewerZoom(
  viewportRef: RefObject<HTMLDivElement | null>,
  imageRef: RefObject<HTMLImageElement | null>,
  resetKey: string,
) {
  const [view, setView] = useState<ImageZoomState>(FIT_VIEW);
  const [dragging, setDragging] = useState(false);
  const [gesturing, setGesturing] = useState(false);
  const viewRef = useRef<ImageZoomState>(FIT_VIEW);
  viewRef.current = view;

  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);
  const pinchRef = useRef<{ startDistance: number; startScale: number } | null>(null);
  const gestureTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useCallback(() => {
    const viewport = elementSize(viewportRef.current);
    const img = imageRef.current;
    // offsetWidth/offsetHeight ignore CSS transform scale, even during transitions.
    const image = img && (img.offsetWidth > 0 || img.offsetHeight > 0)
      ? { width: img.offsetWidth, height: img.offsetHeight }
      : img ? elementSize(img) : viewport;
    return { viewport, image };
  }, [imageRef, viewportRef]);

  const markGesturing = useCallback(() => {
    setGesturing(true);
    if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
    gestureTimerRef.current = setTimeout(() => setGesturing(false), 120);
  }, []);

  const reset = useCallback(() => {
    dragRef.current = null;
    pinchRef.current = null;
    setDragging(false);
    setGesturing(false);
    setView(FIT_VIEW);
  }, []);

  useEffect(() => {
    reset();
  }, [reset, resetKey]);

  useEffect(() => () => {
    if (gestureTimerRef.current) clearTimeout(gestureTimerRef.current);
  }, []);

  const zoomIn = useCallback(() => {
    const { image, viewport } = measure();
    setView((current) => stepZoom(current, 1, image, viewport));
  }, [measure]);

  const zoomOut = useCallback(() => {
    const { image, viewport } = measure();
    setView((current) => stepZoom(current, -1, image, viewport));
  }, [measure]);

  const toggleActualSize = useCallback((clientX?: number, clientY?: number) => {
    if (viewRef.current.scale > IMAGE_ZOOM_MIN + 0.01) {
      reset();
      return;
    }
    const { image, viewport } = measure();
    const img = imageRef.current;
    const natural: Size = { width: img?.naturalWidth ?? 0, height: img?.naturalHeight ?? 0 };
    const nextScale = actualSizeScale(natural, image);
    const pointer = clientX !== undefined && clientY !== undefined
      ? viewportCenterOffset(viewportRef.current, clientX, clientY)
      : { x: 0, y: 0 };
    setView((current) => zoomAtPoint(current, nextScale, pointer, image, viewport));
  }, [imageRef, measure, reset, viewportRef]);

  useEffect(() => {
    const viewportEl = viewportRef.current;
    if (!viewportEl) return;

    const onWheel = (event: WheelEvent) => {
      const { image, viewport } = measure();
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        markGesturing();
        const pointer = viewportCenterOffset(viewportEl, event.clientX, event.clientY);
        setView((current) => zoomAtPoint(current, wheelZoomScale(current.scale, event.deltaY), pointer, image, viewport));
        return;
      }
      if (viewRef.current.scale > IMAGE_ZOOM_MIN + 0.01) {
        event.preventDefault();
        markGesturing();
        setView((current) => {
          const pan = clampPan(current.x - event.deltaX, current.y - event.deltaY, current.scale, image, viewport);
          return { scale: current.scale, x: pan.x, y: pan.y };
        });
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        const a = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
        const b = { x: event.touches[1]!.clientX, y: event.touches[1]!.clientY };
        pinchRef.current = { startDistance: pinchDistance(a, b), startScale: viewRef.current.scale };
        dragRef.current = null;
        setDragging(false);
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      const pinch = pinchRef.current;
      if (event.touches.length !== 2 || !pinch || pinch.startDistance <= 0) return;
      event.preventDefault();
      markGesturing();
      const a = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
      const b = { x: event.touches[1]!.clientX, y: event.touches[1]!.clientY };
      const nextScale = pinch.startScale * (pinchDistance(a, b) / pinch.startDistance);
      const midpoint = viewportCenterOffset(viewportEl, (a.x + b.x) / 2, (a.y + b.y) / 2);
      const { image, viewport } = measure();
      setView((current) => zoomAtPoint(current, nextScale, midpoint, image, viewport));
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) pinchRef.current = null;
    };

    viewportEl.addEventListener("wheel", onWheel, { passive: false });
    viewportEl.addEventListener("touchstart", onTouchStart, { passive: true });
    viewportEl.addEventListener("touchmove", onTouchMove, { passive: false });
    viewportEl.addEventListener("touchend", onTouchEnd);
    viewportEl.addEventListener("touchcancel", onTouchEnd);
    return () => {
      viewportEl.removeEventListener("wheel", onWheel);
      viewportEl.removeEventListener("touchstart", onTouchStart);
      viewportEl.removeEventListener("touchmove", onTouchMove);
      viewportEl.removeEventListener("touchend", onTouchEnd);
      viewportEl.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [markGesturing, measure, viewportRef]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest("button")) return;
    if (event.button !== 0 || pinchRef.current || viewRef.current.scale <= IMAGE_ZOOM_MIN + 0.01) return;
    if (event.pointerType === "touch" && dragRef.current && dragRef.current.pointerId !== event.pointerId) {
      dragRef.current = null;
      setDragging(false);
      return;
    }
    event.preventDefault();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewRef.current.x,
      originY: viewRef.current.y,
    };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || pinchRef.current || drag.pointerId !== event.pointerId) return;
    const { image, viewport } = measure();
    const pan = clampPan(
      drag.originX + (event.clientX - drag.startX),
      drag.originY + (event.clientY - drag.startY),
      viewRef.current.scale,
      image,
      viewport,
    );
    setView((current) => ({ scale: current.scale, x: pan.x, y: pan.y }));
  }, [measure]);

  const endDrag = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }, []);

  const zoomed = view.scale > IMAGE_ZOOM_MIN + 0.01;
  const transform = zoomed || view.x !== 0 || view.y !== 0
    ? `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`
    : undefined;

  return {
    scale: view.scale,
    zoomed,
    dragging,
    gesturing,
    transform,
    zoomIn,
    zoomOut,
    reset,
    toggleActualSize,
    dragHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
    },
  };
}
